import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { SyncError } from "../src/data.ts";
import { deferred, fixture } from "./helpers.ts";

beforeEach((t) => {
	if ("mock" in t) t.mock.method(console, "error", () => {});
});

for (const [item, other] of [
	["plugin:p2", "plugin:p1"],
	["theme:Minimal", "plugin:p1"],
] as const) {
	void test(`${item}: joining a list installs what is missing and adds what is installed`, async () => {
		const f = fixture();
		f.applied = new Map();
		f.installed.clear();
		f.installed.set(item, "Local");
		f.installed.set("plugin:private", "Private");
		await f.core().check();
		assert.deepEqual(
			f.list,
			new Map([
				[other, 1],
				[item, 1],
			]),
		);
		assert.deepEqual(f.operations, [`install ${other}`]);
		assert.equal(f.installed.has("plugin:private"), true);
	});
	void test(`${item}: a removal made elsewhere is applied once, even after delisting`, async () => {
		const f = fixture();
		f.list = new Map([
			[other, 1],
			[item, 2],
		]);
		f.applied = new Map([
			[other, 1],
			[item, 1],
		]);
		f.installed.set(item, "Local");
		f.directory.delete(item);
		const core = f.core();
		await core.check();
		assert.deepEqual(f.operations, [`remove ${item}`]);
		assert.equal(f.applied.get(item), 2);
	});
	void test(`${item}: reinstalling after a removal adds it again`, async () => {
		const f = fixture();
		f.list = new Map([
			[other, 1],
			[item, 2],
		]);
		f.applied = f.list;
		f.installed.set(item, "Local");
		await f.core().check();
		assert.equal(f.list.get(item), 3);
		assert.deepEqual(f.operations, []);
	});
	void test(`${item}: a private installation is added when the directory lists it`, async () => {
		const f = fixture();
		f.installed.set(item, "Mine");
		f.directory.delete(item);
		const core = f.core();
		await core.check();
		assert.equal(f.list.has(item), false);
		f.directory.add(item);
		await core.check();
		assert.equal(f.list.get(item), 1);
		assert.deepEqual(f.operations, []);
	});
	void test(`${item}: uninstalling survives a failed save and restart`, async () => {
		const f = fixture();
		f.list = new Map([
			[other, 1],
			[item, 1],
		]);
		f.applied = f.list;
		f.installed.set(item, "Local");
		f.sharedWriteError = true;
		const core = f.core();
		await core.check();
		f.uninstall(item);
		await core.check();
		assert.equal(f.list.get(item), 1);
		core.stop();
		f.sharedWriteError = false;
		await f.core().check();
		assert.equal(f.list.get(item), 2);
		assert.deepEqual(f.operations, []);
	});
}
void test("missing files are reinstalled, never treated as a removal", async () => {
	const f = fixture();
	f.installed.clear();
	await f.core().check();
	assert.deepEqual(f.operations, ["install plugin:p1"]);
	assert.equal(f.list.get("plugin:p1"), 1);
});
void test("uninstalling before the first check is recorded", async () => {
	const f = fixture();
	f.applied = new Map();
	const core = f.core();
	f.uninstall("plugin:p1");
	assert.equal(f.scans, 0);
	await core.check();
	assert.equal(f.list.get("plugin:p1"), 2);
	assert.deepEqual(f.operations, []);
});
void test("uninstalling a private plugin leaves no record", async () => {
	const f = fixture();
	const core = f.core();
	f.uninstall("plugin:private");
	await core.check();
	assert.equal(f.list.has("plugin:private"), false);
	assert.equal(f.applied.has("plugin:private"), false);
});
void test("a lost or outdated list is repaired from this device", async () => {
	for (const list of [[], [["plugin:p2", 1]]] as [string, number][][]) {
		const f = fixture();
		f.applied = new Map([
			["plugin:p1", 1],
			["plugin:p2", 2],
		]);
		f.list = new Map(list);
		await f.core().check();
		assert.deepEqual(
			f.list,
			new Map([
				["plugin:p1", 1],
				["plugin:p2", 2],
			]),
		);
		assert.deepEqual(f.operations, []);
	}
});
void test("unreadable data and failed inspection never cause changes", async () => {
	for (const hook of ["update", "scan"] as const) {
		const f = fixture();
		f.list = new Map([["plugin:p1", 2]]);
		f.hooks[hook] = () => {
			throw new SyncError("invalid-data", "Merge conflict");
		};
		const core = f.core();
		await core.check();
		assert.equal(core.snapshot.phase, "error");
		assert.deepEqual(f.operations, []);
	}
});
for (const boundary of ["update", "prepare", "read"] as const) {
	void test(`stopping during ${boundary} prevents removal`, async () => {
		const f = fixture();
		f.list = new Map([["plugin:p1", 2]]);
		const core = f.core();
		f.hooks[boundary] = () => core.stop();
		await core.check();
		assert.deepEqual(f.operations, []);
		assert.equal(core.snapshot.phase, "stopped");
		f.uninstall("plugin:p1");
		await core.check();
		assert.equal(f.applied.get("plugin:p1"), 1);
	});
}
void test("a newer decision during preparation replaces the planned removal", async () => {
	const f = fixture();
	f.list = new Map([["plugin:p1", 2]]);
	f.hooks.prepare = () => {
		f.list = new Map([["plugin:p1", 3]]);
	};
	const core = f.core();
	await core.check();
	assert.deepEqual(f.operations, []);
	assert.equal(core.snapshot.phase, "idle");
	assert.equal(f.applied.get("plugin:p1"), 3);
});
void test("a user action during preparation interrupts the plan until it finishes", async () => {
	const f = fixture();
	f.list = new Map([["plugin:p1", 2]]);
	const core = f.core();
	f.hooks.prepare = () => {
		f.hooks.prepare = null;
		f.emit({ type: "started" });
	};
	await core.check();
	assert.deepEqual(f.operations, []);
	assert.equal(core.snapshot.phase, "waiting");
	f.emit({ type: "finished" });
	await core.check();
	assert.deepEqual(f.operations, ["remove plugin:p1"]);
});
void test("failed operations are reported and retried", async () => {
	const f = fixture();
	f.list = new Map([
		["plugin:p1", 1],
		["plugin:p2", 1],
	]);
	f.hooks.run = () => {
		throw new Error("Download failed");
	};
	const core = f.core();
	await core.check();
	assert.deepEqual(
		core.snapshot.issues.map((issue) => issue.message),
		["Download failed"],
	);
	assert.equal(f.applied.has("plugin:p2"), false);
	assert.deepEqual(f.notifications, []);
	f.hooks.run = null;
	await core.check();
	assert.deepEqual(core.snapshot.issues, []);
	assert.equal(f.applied.get("plugin:p2"), 1);
});
void test("concurrent checks share one run", async () => {
	const f = fixture();
	const core = f.core();
	assert.equal(core.check(), core.check());
	await core.check();
	assert.deepEqual(f.operations, []);
	assert.deepEqual(f.notifications, []);
});
void test("sustained changes stop retrying and show waiting", async () => {
	const f = fixture();
	const core = f.core();
	f.hooks.scan = () => core.invalidate();
	await core.check();
	assert.equal(f.scans, 4);
	assert.equal(core.snapshot.phase, "waiting");
	f.hooks.scan = null;
	await core.check();
	assert.equal(core.snapshot.phase, "idle");
});
void test("new installations are activated once, even when interrupted", async () => {
	for (const interrupted of [false, true]) {
		const f = fixture();
		f.list = new Map([
			["plugin:p1", 1],
			["plugin:p2", 1],
			["theme:Minimal", 1],
		]);
		const activated: string[] = [];
		f.services.activate = async (_, items) => {
			activated.push(...items.map((item) => item.id));
		};
		const core = f.core();
		if (interrupted) f.hooks.run = () => core.invalidate();
		await core.check();
		await core.check();
		assert.deepEqual(activated, ["p2", "Minimal"]);
		assert.deepEqual(f.notifications, ["Plugback: installed 1 plugin and 1 theme."]);
	}
});
void test("a failed activation is reported and retried", async () => {
	const f = fixture();
	f.list = new Map([
		["plugin:p1", 1],
		["plugin:p2", 1],
	]);
	let attempts = 0;
	f.services.activate = () =>
		attempts++ ? Promise.resolve() : Promise.reject(new Error("Enable failed"));
	const core = f.core();
	await core.check();
	assert.equal(core.snapshot.error?.message, "Enable failed");
	await core.check();
	assert.equal(core.snapshot.phase, "idle");
	assert.equal(attempts, 2);
});
void test("notices name what was added, installed, and removed", async () => {
	const f = fixture();
	f.list = new Map([
		["plugin:p1", 2],
		["theme:Minimal", 1],
		["theme:Things", 1],
	]);
	f.installed.set("plugin:p2", "Two");
	await f.core().check();
	assert.deepEqual(f.notifications, [
		"Plugback: added 1 plugin from this device to your list.",
		"Plugback: installed 2 themes.",
		"Plugback: removed 1 plugin.",
	]);
});
void test("a repeated failure notifies once until sync recovers", async () => {
	const f = fixture();
	const core = f.core();
	for (const [failing, count] of [
		[true, 1],
		[true, 1],
		[false, 1],
		[true, 2],
	] as const) {
		f.sharedWriteError = failing;
		await core.check();
		assert.equal(f.notifications.length, count);
	}
});
void test("an uninstall that couldn’t be saved locally is kept and retried", async () => {
	const f = fixture();
	const core = f.core();
	f.deviceWriteError = true;
	f.uninstall("plugin:p1");
	assert.equal(core.snapshot.phase, "error");
	f.deviceWriteError = false;
	await core.check();
	assert.equal(f.list.get("plugin:p1"), 2);
	assert.equal(f.applied.get("plugin:p1"), 2);
});
void test("checks wait for all native operations to finish", async () => {
	const f = fixture();
	const core = f.core();
	await core.check();
	const completed = deferred<void>();
	core.subscribe((snapshot) => {
		if (snapshot.phase === "idle" && snapshot.list?.has("plugin:p2")) completed.resolve();
	});
	const before = f.scans;
	f.emit({ type: "started" });
	f.emit({ type: "started" });
	f.installed.set("plugin:p2", "Two");
	f.emit({ type: "finished" });
	assert.equal(f.scans, before);
	f.emit({ type: "finished" });
	await completed.promise;
	assert.equal(f.list.get("plugin:p2"), 1);
});
void test("a plugin unavailable on this device is not logged as a failure", async (t) => {
	const f = fixture();
	f.installed.clear();
	const logged = t.mock.method(console, "error", () => {});
	f.services.extensions.prepare = () =>
		Promise.resolve({ skip: "Only available on desktop.", unavailable: true });
	const core = f.core();
	await core.check();
	assert.equal(core.snapshot.issues[0]?.code, "unavailable");
	assert.equal(logged.mock.callCount(), 0);
});
