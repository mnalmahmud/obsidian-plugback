import {
	Interrupted,
	SyncError,
	key,
	noticeMessage,
	parseKey,
	problem,
	reconcile,
	uninstalled,
	type Action,
	type Guard,
	type List,
	type NativeEvent,
	type Services,
	type Snapshot,
} from "./data.ts";

function describe(items: readonly { kind: Action["kind"] }[]): string {
	return (["plugin", "theme"] as const)
		.map((kind) => [items.filter((item) => item.kind === kind).length, kind] as const)
		.filter(([count]) => count)
		.map(([count, kind]) => `${count} ${kind}${count === 1 ? "" : "s"}`)
		.join(" and ");
}
export class Core {
	private stopped = false;
	private readonly listeners = new Set<(snapshot: Snapshot) => void>();
	private applied: List;
	private generation = 0;
	private nativeOperations = 0;
	private ready = false;
	private readonly detachNative: () => void;
	private dirty = false;
	private job: Promise<void> | null = null;
	private lastNotice = "";
	private readonly restored = new Map<string, Action>();
	/** Completed changes not yet announced; kept when a pass is interrupted. */
	private completed: Action[] = [];
	private view: Snapshot = {
		phase: "idle",
		list: null,
		installed: null,
		issues: [],
		error: null,
		lastChecked: null,
	};
	private readonly services: Services;
	constructor(services: Services) {
		this.services = services;
		this.applied = services.device.read();
		this.detachNative = services.observe((event) => this.onNativeEvent(event));
	}
	get snapshot(): Snapshot {
		return this.view;
	}
	subscribe(listener: (snapshot: Snapshot) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	stop(): void {
		this.stopped = true;
		this.detachNative();
		this.view = { ...this.view, phase: "stopped" };
		this.listeners.clear();
	}
	invalidate(): void {
		this.generation++;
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
	private onNativeEvent(event: NativeEvent): void {
		if (this.stopped) {
			return;
		}
		switch (event.type) {
			case "started":
				this.nativeOperations++;
				this.invalidate();
				break;
			case "removed":
				this.invalidate();
				this.restored.delete(event.key);
				this.applied = uninstalled(event.key, this.applied, this.view.list);
				try {
					this.services.device.write(this.applied);
				} catch (error) {
					this.fail(error);
				}
				break;
			case "finished":
				this.nativeOperations--;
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
				return;
			}
			try {
				this.publish({ phase: "checking", error: null });
				await this.pass();
			} catch (error) {
				if (error instanceof Interrupted) {
					this.dirty = true;
					continue;
				}
				this.dirty = false;
				this.fail(error);
			}
		}
		if (this.dirty) {
			this.publish({ phase: "waiting" });
		}
	}
	private require(guard: Guard): void {
		if (!guard()) {
			throw new Interrupted();
		}
	}
	private async pass(): Promise<void> {
		const { services } = this;
		const generation = this.generation;
		const guard = () =>
			!this.stopped && generation === this.generation && this.nativeOperations === 0;
		let installed = await services.extensions.scan();
		this.require(guard);
		let plan!: ReturnType<typeof reconcile>;
		const list = await services.shared.update((current) => {
			plan = reconcile(current, this.applied, installed);
			return plan.list;
		}, guard);
		this.require(guard);
		this.applied = plan.applied;
		services.device.write(this.applied);
		if (plan.added.length)
			services.notify(
				`Plugback: added ${describe(plan.added.map((item) => parseKey(item)!))} from this device to your list.`,
			);
		const issues = new Map(
			this.view.issues
				.filter((issue) => plan.actions.some((action) => key(action) === key(issue.action)))
				.map((issue) => [key(issue.action), issue]),
		);
		this.publish({ list, installed, issues: [...issues.values()] });
		for (const action of plan.actions) {
			try {
				await this.apply(action, action.number, guard);
				issues.delete(key(action));
			} catch (error) {
				if (error instanceof Interrupted || problem(error).code === "invalid-data") throw error;
				const issue = { action, ...problem(error) };
				if (issue.code !== "unavailable")
					console.error(
						`[Plugback] Couldn’t ${action.present ? "install" : "remove"} ${action.kind} ${action.id}`,
						error,
					);
				issues.set(key(action), issue);
			}
		}
		this.require(guard);
		installed = await services.extensions.scan();
		this.require(guard);
		this.publish({ installed, issues: [...issues.values()] });
		if (this.restored.size) {
			await services.activate?.(guard, [...this.restored.values()]);
			this.require(guard);
			this.restored.clear();
		}
		this.lastNotice = "";
		this.publish({ phase: "idle", lastChecked: Date.now() });
		for (const present of [true, false]) {
			const text = describe(this.completed.filter((action) => action.present === present));
			if (text) services.notify(`Plugback: ${present ? "installed" : "removed"} ${text}.`);
		}
		this.completed = [];
	}
	private async apply(action: Action, number: number, guard: Guard): Promise<void> {
		const { extensions, shared } = this.services;
		for (let upgrade = false; ; upgrade = true) {
			const prepared = await extensions.prepare(action, { upgrade });
			this.require(guard);
			if ("skip" in prepared)
				throw new SyncError(prepared.unavailable ? "unavailable" : "failed", prepared.skip);
			const latest = await shared.read();
			this.require(guard);
			if (latest.get(key(action)) !== number) throw new Interrupted();
			try {
				await prepared.run();
				if ((await extensions.has(action)) !== action.present)
					throw new SyncError(
						"failed",
						action.present
							? `The ${action.kind} installation didn’t finish.`
							: `The ${action.kind} couldn’t be removed.`,
					);
			} catch (error) {
				this.require(guard);
				if (!prepared.repair || upgrade) throw error;
				console.warn("[Plugback] Repair failed; trying the latest compatible version", error);
				continue;
			}
			// Keep the result even if this pass was interrupted, so the next one can finish it.
			this.completed.push(action);
			if (action.present) this.restored.set(key(action), action);
			else this.restored.delete(key(action));
			const previous = this.applied.get(key(action)) ?? 0;
			this.applied = new Map(this.applied).set(key(action), Math.max(number, previous));
			this.services.device.write(this.applied);
			this.require(guard);
			return;
		}
	}
	private fail(error: unknown): void {
		const failure = problem(error);
		this.publish({ phase: "error", error: failure });
		if (!this.stopped && failure.message !== this.lastNotice) {
			console.error("[Plugback] Sync failed", error);
			this.lastNotice = failure.message;
			this.services.notify(`Plugback: sync failed: ${noticeMessage(error)}`);
		}
	}
	private publish(change: Partial<Snapshot>): void {
		if (this.stopped) {
			return;
		}
		this.view = { ...this.view, ...change };
		for (const listener of this.listeners) {
			try {
				listener(this.view);
			} catch (error) {
				console.error("[Plugback] Status listener failed", error);
			}
		}
	}
}
