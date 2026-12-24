import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { build } from "esbuild";
import type { Snapshot } from "../src/data.ts";
import { fixture } from "./helpers.ts";

class Element {
	children: Element[] = [];
	controls: Button[] = [];
	get buttons(): Button[] {
		return [...this.controls, ...this.children.flatMap((child) => child.buttons)];
	}
	text = "";
	open = false;
	scrollTop = 0;
	hidden = false;
	cls = "";
	addClass(cls: string): void {
		this.cls = [...new Set([...this.cls.split(" "), cls])].filter(Boolean).join(" ");
	}
	setText(text: string): void {
		this.text = text;
	}
	setAttribute(_name: string, _value: string): void {}
	find(cls: string): Element | undefined {
		return this.cls.split(" ").includes(cls)
			? this
			: this.children.map((child) => child.find(cls)).find(Boolean);
	}
	get content(): string {
		return [this.text, ...this.children.map((child) => child.content)].join(" ");
	}
	empty(): void {
		this.children = [];
		this.scrollTop = 0;
		this.controls.length = 0;
	}
	private append(options?: { text?: string; cls?: string }): Element {
		const el = new Element();
		el.text = options?.text ?? "";
		el.cls = options?.cls ?? "";
		this.children.push(el);
		return el;
	}
	createEl(_tag: string, options?: { text?: string; cls?: string }): Element {
		return this.append(options);
	}
	createDiv(options?: { text?: string; cls?: string }): Element {
		return this.append(options);
	}
	createSpan(options?: { text?: string; cls?: string }): Element {
		return this.append(options);
	}
	addEventListener(): void {}
}
interface Button {
	text: string;
	disabled: boolean;
	click: () => void;
}
class Setting {
	settingEl: Element;
	nameEl: Element;
	descEl: Element;
	constructor(el: Element) {
		this.settingEl = el.createDiv({ cls: "setting-item" });
		this.nameEl = this.settingEl.createDiv({ cls: "setting-item-name" });
		this.descEl = this.settingEl.createDiv({ cls: "setting-item-description" });
	}
	setName(text: string): this {
		this.nameEl.setText(text);
		return this;
	}
	setDesc(text: string): this {
		this.descEl.setText(text);
		return this;
	}
	addButton(callback: (button: object) => void): this {
		const state: Button = { text: "", disabled: false, click: () => {} };
		this.settingEl.controls.push(state);
		const button = {
			setButtonText(text: string) {
				state.text = text;
				return button;
			},
			setCta() {
				return button;
			},
			setDisabled(value: boolean) {
				state.disabled = value;
				return button;
			},
			onClick(fn: () => void) {
				state.click = fn;
				return button;
			},
		};
		callback(button);
		return this;
	}
}
class Tab {
	containerEl = new Element();
}
const output = await build({
	entryPoints: ["src/ui.ts"],
	bundle: true,
	write: false,
	format: "cjs",
	platform: "node",
	external: ["obsidian"],
});
const mod: { exports: unknown } = { exports: {} };
runInNewContext(output.outputFiles[0]!.text, {
	module: mod,
	exports: mod.exports,
	require: () => ({ PluginSettingTab: Tab, Setting }),
});
const ui = mod.exports as {
	statusText(snapshot: Snapshot): string;
	counts(wanted: readonly string[], installed: ReadonlyMap<string, string>): string;
	PlugbackSettingTab: new (
		app: unknown,
		plugin: unknown,
		core: unknown,
		unavailable: null,
	) => {
		containerEl: Element;
		display(): void;
		hide(): void;
		getSettingDefinitions(): Array<{
			type: "group";
			cls: string;
			items: Array<{
				name: string;
				desc?: string;
				aliases?: string[];
				render(setting: Setting): () => void;
			}>;
		}>;
	};
};
function settingsFixture(snapshot: Snapshot) {
	const listeners = new Set<(snapshot: Snapshot) => void>();
	const tab = new ui.PlugbackSettingTab(
		{},
		{},
		{
			snapshot,
			subscribe(listener: (snapshot: Snapshot) => void) {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			},
		},
		null,
	);
	return {
		tab,
		render: (next: Snapshot) => {
			for (const listener of listeners) listener(next);
		},
	};
}

void test("settings subscribe only while visible and read snapshots without inspection", () => {
	const f = fixture();
	const core = f.core();
	let subscribed = 0;
	let unsubscribed = 0;
	const proxy = {
		get snapshot() {
			return core.snapshot;
		},
		subscribe: (_listener: (snapshot: Snapshot) => void) => {
			subscribed++;
			return () => {
				unsubscribed++;
			};
		},
	};
	const tab = new ui.PlugbackSettingTab({}, {}, proxy, null);
	tab.display();
	tab.hide();
	assert.ok(subscribed > 0);
	assert.equal(unsubscribed, subscribed);
	assert.equal(f.scans, 0);
});
void test("Check now is the only action and is disabled during a running check", () => {
	const f = fixture();
	const snapshot: Snapshot = { ...f.core().snapshot, phase: "checking" };
	const tab = new ui.PlugbackSettingTab({}, {}, { snapshot, subscribe: () => () => {} }, null);
	tab.display();
	assert.deepEqual(
		tab.containerEl.buttons.map(({ text, disabled }) => [text, disabled]),
		[["Check now", true]],
	);
	tab.hide();
});

void test("status is derived from typed state and preserves actionable storage guidance", async () => {
	const f = fixture();
	const core = f.core();
	assert.equal(ui.statusText(core.snapshot), "");
	await core.check();
	assert.equal(ui.statusText(core.snapshot), "Up to date.");
	const snapshot: Snapshot = { ...core.snapshot };
	snapshot.phase = "error";
	snapshot.error = {
		code: "failed",
		message: "Disk full",
	};
	assert.equal(ui.statusText(snapshot), `Unable to sync.\n${snapshot.error.message}`);
	snapshot.error = { code: "invalid-data", message: "Invalid" };
	assert.match(ui.statusText(snapshot), /Check your vault’s sync for errors, then check again\./);
	snapshot.error = null;
	assert.equal(
		ui.statusText(snapshot),
		"Unable to sync.\nSomething went wrong. Try checking again.",
	);
});
void test("counts include only synced extensions and show missing only when needed", () => {
	assert.equal(
		ui.counts(
			["a", "b"],
			new Map([
				["a", "A"],
				["custom", "Custom"],
			]),
		),
		"1 installed · 1 missing",
	);
	assert.equal(
		ui.counts(
			["a"],
			new Map([
				["a", "A"],
				["custom", "Custom"],
			]),
		),
		"1 installed",
	);
	assert.equal(ui.counts([], new Map()), "0 installed");
});

void test("snapshot updates retain controls and open inventories while showing failures before inventory", async () => {
	const f = fixture();
	const core = f.core();
	await core.check();
	const items = Array.from({ length: 30 }, (_, i) => `plugin:p${i + 1}`);
	const snapshot: Snapshot = {
		...core.snapshot,
		list: new Map(items.map((item) => [item, 1])),
		installed: { names: new Map(items.map((item) => [item, item])), directory: new Set() },
	};
	const { tab, render } = settingsFixture(snapshot);
	tab.display();
	const root = tab.containerEl.find("plugback-settings")!;
	const inventory = root.find("plugback-inventory")!;
	inventory.open = true;
	const list = inventory.find("plugback-inventory-list")!;
	list.scrollTop = 120;
	const check = tab.containerEl.buttons[0];
	snapshot.phase = "checking";
	render(snapshot);
	assert.equal(tab.containerEl.buttons.length, 1);
	assert.equal(tab.containerEl.buttons[0], check);
	assert.equal(check!.disabled, true);
	assert.equal(root.find("plugback-inventory"), inventory);
	assert.equal(inventory.open, true);
	assert.equal(list.scrollTop, 120);
	snapshot.phase = "idle";
	snapshot.issues = [
		{
			code: "failed",
			action: { kind: "plugin", id: "p2", present: true },
			message: "Download failed",
		},
	];
	render(snapshot);
	assert.equal(check!.disabled, false);
	const issues = root.find("plugback-issues")!;
	assert.equal(issues.hidden, false);
	assert.match(issues.content, /Couldn’t install plugin p2.*Download failed/);
	assert.ok(
		root.children.indexOf(issues) < root.children.indexOf(root.find("plugback-inventory-row")!),
	);
	assert.match(root.find("plugback-status")!.content, /Sync finished with errors/);
	snapshot.issues = [];
	render(snapshot);
	assert.equal(issues.hidden, true);
	tab.hide();
});

void test("inventories show wanted plugins and themes, including missing and desktop-only ones", () => {
	const f = fixture();
	const empty = f.core().snapshot;
	const { tab, render } = settingsFixture(empty);
	tab.display();
	assert.doesNotMatch(tab.containerEl.content, /installed|No plugins/);
	const snapshot: Snapshot = {
		...empty,
		phase: "idle",
		lastChecked: 1,
		list: new Map([
			["plugin:p1", 1],
			["plugin:missing", 1],
			["plugin:desk", 3],
			["plugin:removed", 2],
			["theme:Synced Theme", 1],
		]),
		installed: {
			names: new Map([
				["plugin:p1", "One"],
				["plugin:private", "Private"],
				["theme:Synced Theme", "Synced Theme"],
			]),
			directory: new Set(),
		},
		issues: [
			{
				code: "unavailable",
				action: { kind: "plugin", id: "desk", present: true },
				message: "This plugin is only available on desktop.",
			},
		],
	};
	render(snapshot);
	const { content } = tab.containerEl;
	assert.match(content, /Up to date/);
	assert.equal(tab.containerEl.find("plugback-issues")!.hidden, true);
	assert.match(content, /1 installed · 1 missing/);
	assert.match(content, /One p1 Installed/);
	assert.match(content, /missing Missing/);
	assert.match(content, /desk Desktop only/);
	assert.match(content, /Synced Theme Installed/);
	assert.doesNotMatch(content, /removed|Private/);
	render({ ...snapshot, list: new Map() });
	assert.match(tab.containerEl.content, /No plugins to sync/);
	assert.match(tab.containerEl.content, /No themes to sync/);
	tab.hide();
});

void test("declarative settings render independent searchable rows without nested settings", async () => {
	const f = fixture();
	const core = f.core();
	const tab = new ui.PlugbackSettingTab({}, {}, core, null);
	const groups = tab.getSettingDefinitions();
	assert.equal(groups.length, 2);
	assert.deepEqual(Array.from(groups.flatMap((group) => group.items.map((item) => item.name))), [
		"Sync",
		"Couldn’t sync",
		"Plugins",
		"Themes",
	]);
	assert.deepEqual(Array.from(groups[0]!.items[0]!.aliases!), ["Check now"]);
	assert.equal(f.scans, 0);
	const root = new Element();
	const rows = groups.flatMap((group) => {
		const container = root.createDiv({ cls: group.cls });
		return group.items.map((definition) => {
			const setting = new Setting(container)
				.setName(definition.name)
				.setDesc(definition.desc ?? "");
			const cleanup = definition.render(setting);
			return { name: definition.name, setting, cleanup };
		});
	});
	assert.deepEqual(
		root.buttons.map((button) => button.text),
		["Check now"],
	);
	for (const { setting } of rows) {
		assert.equal(
			setting.settingEl.children.some((child) => child.find("setting-item")),
			false,
		);
	}
	await core.check();
	assert.match(root.content, /Up to date/);
	const plugins = rows.find((row) => row.name === "Plugins")!;
	const before = plugins.setting.settingEl.content;
	plugins.cleanup();
	f.list = new Map([
		["plugin:p1", 1],
		["plugin:p2", 1],
		["theme:Minimal", 1],
	]);
	await core.check();
	assert.equal(plugins.setting.settingEl.content, before);
	assert.match(rows.find((row) => row.name === "Themes")!.setting.settingEl.content, /1 installed/);
	core.stop();
	assert.equal(plugins.setting.settingEl.content, before);
	assert.match(rows[0]!.setting.settingEl.content, /Up to date/);
	for (const row of rows) row.cleanup();
	tab.hide();
});
