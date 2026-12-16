import {
	SEED_ID,
	createData,
	isValidPluginId,
	isValidThemeName,
	type Data,
	eligible,
	emptyDevice,
	Interrupted,
	key,
	mergeIntents,
	plan,
	problem,
	noticeMessage,
	SyncError,
	type Action,
	type DeviceState,
	type Guard,
	type Installed,
	type Intent,
	type Services,
	type Snapshot,
	type NativeEvent,
} from "./data.ts";

const MISSING_LIST = "Your saved plugin and theme list is missing. Restore it to continue syncing.";

function fatal(error: unknown) {
	return (
		error instanceof Interrupted ||
		(error instanceof SyncError && (error.code === "missing-data" || error.code === "invalid-data"))
	);
}
export class Core {
	private stopped = false;
	private readonly listeners = new Set<(snapshot: Snapshot) => void>();
	private device: DeviceState = emptyDevice();
	private deviceDirty = false;
	private loadFailed = false;
	private generation = 0;
	private nativeOperations = 0;
	private ready = false;
	private readonly detachNative: () => void;
	private dirty = false;
	private mergeRequested = false;
	private job: Promise<void> | null = null;
	private lastNotice = "";
	private readonly restored = new Map<string, Action>();
	private view: Omit<Snapshot, "initialized"> = {
		phase: "idle",
		data: null,
		installed: null,
		issues: [],
		error: null,
		lastChecked: null,
	};
	private readonly services: Services;
	constructor(services: Services) {
		this.services = services;
		try {
			this.device = services.device.read();
		} catch (error) {
			this.loadFailed = true;
			this.fail(error);
		}
		this.detachNative = services.observe((event) => this.onNativeEvent(event));
	}
	get snapshot(): Snapshot {
		const view = this.view;
		return {
			...view,
			initialized: this.device.initialized,
			data: view.data
				? createData(view.data.plugins, view.data.themes, this.services.selfId)
				: null,
			installed: view.installed
				? {
						plugins: new Map(view.installed.plugins),
						themes: new Map(view.installed.themes),
						managedPlugins: new Set(view.installed.managedPlugins),
						managedThemes: new Set(view.installed.managedThemes),
					}
				: null,
			issues: view.issues.map((issue) => ({ ...issue, action: { ...issue.action } })),
			error: view.error ? { ...view.error } : null,
		};
	}
	subscribe(listener: (snapshot: Snapshot) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	stop(): void {
		if (this.stopped) {
			return;
		}
		this.stopped = true;
		this.detachNative();
		this.nativeOperations = 0;
		this.generation++;
		this.dirty = false;
		this.view = { ...this.view, phase: "stopped" };
		this.listeners.clear();
	}
	invalidate(): void {
		this.generation++;
	}
	record(kind: Action["kind"], id: string, present: boolean): void {
		if (this.stopped || (kind === "plugin" && (id === this.services.selfId || id === SEED_ID))) {
			return;
		}
		if (!(kind === "plugin" ? isValidPluginId(id) : isValidThemeName(id))) {
			return;
		}
		this.restored.delete(key({ kind, id, present }));
		this.generation++;
		const intent: Intent = {
			kind,
			id,
			present,
			sequence: ++this.device.sequence,
		};
		this.device.pending = [...this.device.pending.filter((i) => key(i) !== key(intent)), intent];
		this.deviceDirty = true;
		try {
			this.persist();
		} catch (error) {
			this.fail(error);
		}
		if (this.job) {
			this.dirty = true;
		}
	}
	check(): Promise<void> {
		if (this.stopped) {
			return Promise.resolve();
		}
		this.ready = true;
		this.dirty = true;
		if (!this.job) {
			this.publish({ phase: "checking" });
			this.job = Promise.resolve()
				.then(() => this.drain())
				.finally(() => {
					this.job = null;
				});
		}
		return this.job;
	}

	consolidate(): Promise<void> {
		if (this.stopped) {
			return Promise.resolve();
		}
		this.invalidate();
		this.mergeRequested = true;
		return this.check();
	}
	private onNativeEvent(event: NativeEvent): void {
		if (this.stopped) {
			return;
		}
		switch (event.type) {
			case "started":
				this.nativeOperations++;
				this.invalidate();
				break;
			case "changed":
				this.record(event.action.kind, event.action.id, event.action.present);
				break;
			case "finished":
				this.nativeOperations = Math.max(0, this.nativeOperations - 1);
				if (this.ready && this.nativeOperations === 0) {
					void this.check();
				}
				break;
		}
	}

	private async drain(): Promise<void> {
		for (let pass = 0; this.dirty && pass < 4 && !this.stopped; pass++) {
			this.dirty = false;
			if (this.nativeOperations > 0) {
				this.publish({ phase: "waiting" });
				break;
			}
			try {
				if (this.loadFailed) {
					const buffered = this.device.pending;
					this.device = this.services.device.read();
					this.loadFailed = false;
					this.deviceDirty = false;
					// Sequence buffered changes after the recovered changes.
					for (const intent of buffered) this.record(intent.kind, intent.id, intent.present);
				}
				this.persist();
				this.publish({ phase: "checking", error: null });
				await this.pass();
			} catch (error) {
				if (error instanceof Interrupted) {
					continue;
				}
				if (!this.stopped) {
					this.fail(error);
				}
				this.dirty = false;
				this.mergeRequested = false;
				break;
			}
		}
		if (!this.stopped && this.dirty) {
			this.publish({ phase: "waiting" });
		} else if (!this.stopped && this.view.phase === "checking") {
			this.publish({ phase: "idle" });
		}
	}
	private guard(epoch = this.generation): Guard {
		return () => !this.stopped && epoch === this.generation && this.nativeOperations === 0;
	}
	private require(guard: Guard): void {
		if (!guard()) {
			if (!this.stopped) {
				this.dirty = true;
			}
			throw new Interrupted();
		}
	}
	private persist(): void {
		if (!this.deviceDirty || this.loadFailed) {
			return;
		}
		this.services.device.write(this.device);
		this.deviceDirty = false;
	}
	private async scan(guard: Guard): Promise<Installed> {
		const installed = await this.services.extensions.scan(this.device.pending);
		this.require(guard);
		return installed;
	}
	private async syncList(guard: Guard) {
		const { services } = this;

		let data = await services.shared.read();
		this.require(guard);
		if (!data && this.device.initialized) {
			throw new SyncError("missing-data", MISSING_LIST);
		}
		const installed = await this.scan(guard);
		if (!data && !this.mergeRequested) {
			data = await services.shared.update(
				(current) => current ?? this.captureInstalled(installed),
				guard,
			);
			this.require(guard);
		}
		const { pending, sequence } = this.device;
		const accepted = pending.filter((intent) => eligible(intent, installed, data));
		const consolidating = this.mergeRequested;
		const hadData = data !== null;
		if (accepted.length || consolidating) {
			const additions = consolidating ? this.captureInstalled(installed) : null;
			data = await services.shared.update((current) => {
				if (!current && (hadData || this.device.initialized || !consolidating)) {
					throw new SyncError("missing-data", MISSING_LIST);
				}
				const next = mergeIntents(
					current ?? createData([], [], services.selfId),
					accepted,
					services.selfId,
				);
				return additions
					? createData(
							[...next.plugins, ...additions.plugins],
							[...next.themes, ...additions.themes],
							services.selfId,
						)
					: next;
			}, guard);
			this.require(guard);
		}
		// Acknowledge only changes included in this pass.
		if (!this.device.initialized || pending.length) {
			const next = {
				...this.device,
				initialized: true,
				pending: this.device.pending.filter((i) => i.sequence > sequence),
			};
			services.device.write(next);
			this.device = next;
			this.deviceDirty = false;
		}
		if (consolidating) {
			this.mergeRequested = false;
		}
		if (!data) {
			throw new SyncError("missing-data", MISSING_LIST);
		}
		this.require(guard);
		return { data, installed };
	}
	private async apply(action: Action, guard: Guard): Promise<"synced" | "repaired" | undefined> {
		for (let attempt = 0; attempt < 2; attempt++) {
			let repair = false;
			this.require(guard);
			try {
				const prepared = await this.services.extensions.prepare(action, { upgrade: attempt > 0 });
				this.require(guard);
				if ("skip" in prepared) {
					throw new SyncError("operation", prepared.skip);
				}
				repair = !!prepared.repair;
				const alreadyPresent = await this.services.extensions.has(action);
				this.require(guard);
				if (alreadyPresent === action.present) {
					return;
				}
				const latest = await this.services.shared.read();
				this.require(guard);
				if (!latest) {
					throw new SyncError("missing-data", MISSING_LIST);
				}
				const wanted = (action.kind === "plugin" ? latest.plugins : latest.themes).includes(
					action.id,
				);
				if (wanted !== action.present) {
					this.dirty = true;
					return;
				}
				await prepared.run();
				this.require(guard);
				const present = await this.services.extensions.has(action);
				this.require(guard);
				if (present !== action.present) {
					throw new SyncError(
						"operation",
						action.present
							? `The ${action.kind} installation didn’t finish.`
							: `The ${action.kind} couldn’t be removed.`,
					);
				}
				if (action.present && this.services.activate) this.restored.set(key(action), action);
				else this.restored.delete(key(action));
				return action.present && prepared.repair ? "repaired" : "synced";
			} catch (error) {
				if (fatal(error)) {
					throw error;
				}
				if (action.present && repair && attempt === 0) {
					console.warn("[Plugback] Repair failed; trying the latest compatible version", error);
					continue;
				}
				throw error;
			}
		}
	}
	private async pass(): Promise<void> {
		const { services } = this;
		const guard = this.guard();
		const { data, installed: initial } = await this.syncList(guard);
		this.require(guard);
		const actions = plan(data, initial);
		const issues = new Map(
			this.view.issues
				.filter((i) => actions.some((a) => key(a) === key(i.action)))
				.map((i) => [key(i.action), i]),
		);
		this.publish({
			data,
			installed: initial,
			issues: [...issues.values()],
		});
		const totals = { synced: { plugin: 0, theme: 0 }, repaired: { plugin: 0, theme: 0 } };
		for (const action of actions) {
			try {
				const result = await this.apply(action, guard);
				if (result) totals[result][action.kind]++;
				issues.delete(key(action));
			} catch (error) {
				if (fatal(error)) throw error;
				console.error(
					`[Plugback] Couldn’t ${action.present ? "install" : "remove"} ${action.kind} ${action.id}`,
					error,
				);
				issues.set(key(action), { action, ...problem(error, "operation") });
			}
		}
		this.require(guard);
		const installed = await this.scan(guard);
		this.publish({ installed, issues: [...issues.values()] });
		await this.checkList(data, guard);
		this.require(guard);
		if (services.activate && this.restored.size) {
			await this.restore(data, guard);
			this.require(guard);
			await this.checkList(data, guard);
			this.require(guard);
		}
		this.publish({
			phase: "idle",
			data,
			installed,
			issues: [...issues.values()],
			error: null,
			lastChecked: services.now(),
		});
		for (const verb of ["synced", "repaired"] as const) {
			const counts = totals[verb];
			const parts = [];
			for (const kind of ["plugin", "theme"] as const) {
				const count = counts[kind];
				if (count) parts.push(`${count} ${kind}${count === 1 ? "" : "s"}`);
			}
			if (parts.length) services.notify(`Plugback: ${verb} ${parts.join(" and ")}.`);
		}
	}
	private async checkList(data: Data, guard: Guard) {
		const latest = await this.services.shared.read();
		this.require(guard);
		if (!latest) throw new SyncError("missing-data", MISSING_LIST);
		if (JSON.stringify(latest) !== JSON.stringify(data)) {
			this.dirty = true;
			throw new Interrupted();
		}
	}
	private async restore(data: Data, guard: Guard) {
		const restored = [...this.restored.values()].filter(({ kind, id }) =>
			(kind === "plugin" ? data.plugins : data.themes).includes(id),
		);
		try {
			if (restored.length) await this.services.activate?.(guard, restored);
		} catch (error) {
			throw error instanceof SyncError
				? error
				: new SyncError("operation", problem(error, "operation").message, error);
		}
		this.require(guard);
		this.restored.clear();
	}
	private captureInstalled(installed: Installed): Data {
		return createData(
			[...installed.plugins.keys()].filter((id) => installed.managedPlugins.has(id)),
			[...installed.themes.keys()].filter((id) => installed.managedThemes.has(id)),
			this.services.selfId,
		);
	}
	private fail(error: unknown): void {
		const failure = problem(error, "storage");
		this.publish({ phase: "error", error: failure });
		if (failure.message !== this.lastNotice) {
			console.error("[Plugback] Sync failed", error);
			this.lastNotice = failure.message;
			this.services.notify(`Plugback: sync failed: ${noticeMessage(error)}`);
		}
	}
	private publish(change: Partial<Omit<Snapshot, "initialized">>): void {
		if (this.stopped) {
			return;
		}
		this.view = { ...this.view, ...change };
		if (change.error === null && change.phase === "idle") {
			this.lastNotice = "";
		}
		for (const listener of this.listeners) {
			try {
				listener(this.snapshot);
			} catch (error) {
				console.error("[Plugback] Status listener failed", error);
			}
		}
	}
}
