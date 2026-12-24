import { isInstalled, key, type Snapshot } from "./data.ts";
import {
	PluginSettingTab,
	Setting,
	type App,
	type ButtonComponent,
	type SettingDefinitionItem,
} from "obsidian";
import type { Core } from "./core.ts";

export function statusText(snapshot: Snapshot): string {
	switch (snapshot.phase) {
		case "checking":
			return "Checking…";
		case "waiting":
			return "Waiting for changes to finish.";
		case "stopped":
			return "";
		case "error": {
			const detail = [snapshot.error?.message ?? "Something went wrong. Try checking again."];
			if (snapshot.error?.code === "invalid-data")
				detail.push("Check your vault’s sync for errors, then check again.");
			return `Unable to sync.\n${detail.join(" ")}`;
		}
		case "idle":
			if (snapshot.lastChecked === null) return "";
			return failures(snapshot).length ? "Sync finished with errors." : "Up to date.";
	}
}
function failures(snapshot: Snapshot) {
	return snapshot.issues.filter((issue) => issue.code !== "unavailable");
}
export function counts(wanted: readonly string[], installed: ReadonlyMap<string, string>): string {
	const missing = wanted.filter((id) => !installed.has(id)).length;
	return `${wanted.length - missing} installed${missing ? ` · ${missing} missing` : ""}`;
}

export class PlugbackSettingTab extends PluginSettingTab {
	private readonly cleanups = new Set<() => void>();
	private readonly expanded = new Set<string>();
	private readonly core: Core | null;
	private readonly unavailable: string | null;
	constructor(
		app: App,
		plugin: import("obsidian").Plugin,
		core: Core | null,
		unavailable: string | null,
	) {
		super(app, plugin);
		this.core = core;
		this.unavailable = unavailable;
	}
	override getSettingDefinitions(): SettingDefinitionItem[] {
		if (!this.core)
			return [{ name: "Unable to sync.", desc: this.unavailable ?? "Plugback couldn’t start." }];
		const { sync, issues, inventories } = this.definitions();
		return [
			{ type: "group", cls: "plugback-settings", items: [sync, issues] },
			{ type: "group", cls: "plugback-settings", items: inventories },
		];
	}
	override display(): void {
		this.hide();
		this.containerEl.empty();
		if (!this.core) {
			new Setting(this.containerEl)
				.setName("Unable to sync.")
				.setDesc(this.unavailable ?? "Plugback couldn’t start.");
			return;
		}
		const root = this.containerEl.createDiv({ cls: "plugback-settings" });
		const { sync, issues, inventories } = this.definitions();
		for (const definition of [sync, issues, ...inventories]) {
			const setting = new Setting(root).setName(definition.name);
			definition.render(setting);
		}
	}
	override hide(): void {
		for (const cleanup of this.cleanups) cleanup();
	}
	private watch(render: (snapshot: Snapshot) => void): () => void {
		if (!this.core) return () => {};
		render(this.core.snapshot);
		const unsubscribe = this.core.subscribe(render);
		const cleanup = () => {
			unsubscribe();
			this.cleanups.delete(cleanup);
		};
		this.cleanups.add(cleanup);
		return cleanup;
	}
	private definitions() {
		const sync = {
			name: "Sync",
			aliases: ["Check now"],
			render: (setting: Setting) => {
				setting.settingEl.addClass("plugback-status");
				setting.descEl.setAttribute("role", "status");
				setting.descEl.setAttribute("aria-live", "polite");
				let button: ButtonComponent;
				setting.addButton((control) => {
					button = control
						.setButtonText("Check now")
						.setCta()
						.onClick(() => {
							void this.core?.check();
						});
				});
				return this.watch((snapshot) => {
					const lastChecked =
						snapshot.lastChecked === null
							? ""
							: `Last checked: ${new Date(snapshot.lastChecked).toLocaleString()}.`;
					setting.setDesc([statusText(snapshot), lastChecked].filter(Boolean).join("\n"));
					button.setDisabled(snapshot.phase === "checking" || snapshot.phase === "stopped");
				});
			},
		};
		const issues = {
			name: "Couldn’t sync",
			searchable: false,
			render: (setting: Setting) => {
				setting.settingEl.addClass("plugback-issues");
				return this.watch((snapshot) => {
					const issues = failures(snapshot);
					setting.settingEl.hidden = issues.length === 0;
					setting.descEl.empty();
					for (const issue of issues) {
						const action = issue.action;
						const item = setting.descEl.createDiv({ cls: "plugback-issue" });
						item.createDiv({
							cls: "plugback-issue-title",
							text: `Couldn’t ${action.present ? "install" : "remove"} ${action.kind} ${action.id}.`,
						});
						item.createDiv({ text: issue.message });
					}
				});
			},
		};
		const inventories = (["plugin", "theme"] as const).map((kind) => ({
			name: kind === "plugin" ? "Plugins" : "Themes",
			render: (setting: Setting) => {
				setting.settingEl.empty();
				setting.settingEl.addClass("plugback-inventory-row");
				const details = setting.settingEl.createEl("details", { cls: "plugback-inventory" });
				details.open = this.expanded.has(kind);
				details.addEventListener("toggle", () => {
					if (details.open) this.expanded.add(kind);
					else this.expanded.delete(kind);
				});
				const summary = details.createEl("summary");
				const heading = summary.createSpan({ cls: "plugback-inventory-heading" });
				heading.createSpan({
					cls: "plugback-inventory-title",
					text: kind === "plugin" ? "Plugins" : "Themes",
				});
				const count = heading.createSpan({ cls: "plugback-inventory-count" });
				const list = details.createDiv({ cls: "plugback-inventory-list" });
				return this.watch(({ list: shared, installed, issues }) => {
					const scrollTop = list.scrollTop;
					list.empty();
					count.setText("");
					if (!shared || !installed) return;
					const desktopOnly = new Set(
						issues
							.filter((issue) => issue.code === "unavailable")
							.map((issue) => key(issue.action)),
					);
					const items = [...shared]
						.filter(([item, number]) => item.startsWith(`${kind}:`) && isInstalled(number))
						.map(([item]) => {
							const id = item.slice(kind.length + 1);
							return { item, id, name: installed.names.get(item) ?? id };
						})
						.sort((a, b) => a.name.localeCompare(b.name));
					count.setText(
						counts(
							items.map(({ item }) => item).filter((item) => !desktopOnly.has(item)),
							installed.names,
						),
					);
					if (!items.length)
						list.createEl("p", { cls: "plugback-empty", text: `No ${kind}s to sync.` });
					for (const { item, id, name } of items) {
						const row = list.createDiv({ cls: "plugback-extension" });
						const label = row.createDiv({ cls: "plugback-extension-label" });
						label.createSpan({ text: name });
						if (name !== id) label.createEl("small", { text: id });
						row.createSpan({
							cls: "plugback-extension-state",
							text: installed.names.has(item)
								? "Installed"
								: desktopOnly.has(item)
									? "Desktop only"
									: "Missing",
						});
					}
					list.scrollTop = scrollTop;
				});
			},
		}));
		return { sync, issues, inventories };
	}
}
