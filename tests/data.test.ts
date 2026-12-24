import assert from "node:assert/strict";
import test from "node:test";
import {
	Interrupted,
	SharedFile,
	SyncError,
	formatList,
	isValidPluginId,
	isValidThemeName,
	key,
	noticeMessage,
	parseApplied,
	parseList,
	reconcile,
	uninstalled,
	type List,
} from "../src/data.ts";
import { Files } from "./helpers.ts";

void test("notices lowercase Plugback’s own errors but not names or external errors", () => {
	for (const [error, expected] of [
		[new SyncError("failed", "Network request failed."), "network request failed."],
		[new SyncError("failed", "Obsidian 1.8.7 is required."), "Obsidian 1.8.7 is required."],
		[new Error("EIO: Disk unavailable"), "EIO: Disk unavailable"],
		["HTTP request rejected", "HTTP request rejected"],
	] as const)
		assert.equal(noticeMessage(error), expected);
});
void test("names that could escape their folder are rejected", () => {
	for (const id of ["../escape", "/absolute", "a/b", "a\\b", "..", "", "a\n"])
		assert.equal(isValidPluginId(id), false);
	for (const name of ["../escape", "a/b", " bad", "bad ", "bad\u0000", "bad:"])
		assert.equal(isValidThemeName(name), false);
	assert.equal(isValidThemeName("Minimal Theme"), true);
});
void test("lists are written in a stable order and read back unchanged", () => {
	const list = new Map([
		["theme:Émile", 1],
		["plugin:z", 2],
		["plugin:a", 3],
	]);
	const text = formatList(list);
	assert.equal(
		text,
		'{\n  "schemaVersion": 2,\n  "plugin:a": 3,\n  "plugin:z": 2,\n  "theme:Émile": 1\n}\n',
	);
	assert.deepEqual(parseList(text), new Map([...list].sort()));
	assert.deepEqual(parseList('{"schemaVersion":2,"theme:\\u00c9mile":1}').get("theme:Émile"), 1);
});
void test("version 1 lists become installed items", () => {
	assert.deepEqual(
		parseList('{"schemaVersion":1,"plugins":["a"],"themes":["Minimal"]}'),
		new Map([
			["plugin:a", 1],
			["theme:Minimal", 1],
		]),
	);
});
void test("merge conflicts and duplicate keys keep the higher number", () => {
	const expected = new Map([
		["plugin:a", 3],
		["plugin:b", 2],
		["plugin:c", 1],
	]);
	const conflict = (base = "") => `{
  "schemaVersion": 2,
<<<<<<< HEAD
  "plugin:a": 3,
  "plugin:b": 1
${base}=======
  "plugin:a": 1,
  "plugin:b": 2,
  "plugin:c": 1
>>>>>>> other
}
`;
	assert.deepEqual(parseList(conflict()), expected);
	assert.deepEqual(parseList(conflict('||||||| base\n  "plugin:a": 1\n')), expected);
	assert.equal(parseList('{"schemaVersion":2,"plugin:a":3,"plugin:a":2}').get("plugin:a"), 3);
	const mixed = `<<<<<<< HEAD
{
  "schemaVersion": 2,
  "plugin:a": 2
=======
{
  "schemaVersion": 1,
  "plugins": ["a"],
  "themes": []
>>>>>>> old
}`;
	assert.deepEqual(parseList(mixed), new Map([["plugin:a", 2]]));
});
void test("damaged, unsafe, and unsupported lists are rejected", () => {
	for (const text of [
		"",
		"null",
		"[]",
		"{}",
		"{bad",
		"<<<<<<< HEAD\n{}",
		'<<<<<<< HEAD\n"schemaVersion": 1\n=======\n"schemaVersion": 1\n>>>>>>> x',
		'<<<<<<< HEAD\n"schemaVersion": 2\n=======\n"schemaVersion": 3\n>>>>>>> x',
		'<<<<<<< HEAD\n"schemaVersion": 2,\n"plugin:../bad": 2\n=======\n>>>>>>> x',
		'{"schemaVersion":3}',
		'{"schemaVersion":1,"plugins":["../bad"],"themes":[]}',
		'{"schemaVersion":1,"plugins":[]}',
		'{"schemaVersion":2,"plugin:../bad":2}',
		'{"schemaVersion":2,"plugin:plugback":2}',
		'{"schemaVersion":2,"plugin:plugback-seed":2}',
		'{"schemaVersion":2,"plugin:a":0}',
		'{"schemaVersion":2,"plugin:a":1.5}',
		'{"schemaVersion":2,"plugin:a":"1"}',
		'{"schemaVersion":2,"other":1}',
	])
		assert.throws(() => parseList(text), { code: "invalid-data" }, text);
});
void test("shared updates use the file’s latest contents", async () => {
	const files = new Files();
	files.content.set("data.json", formatList(new Map([["plugin:one", 1]])));
	files.beforeProcess = () =>
		files.content.set("data.json", formatList(new Map([["plugin:remote", 1]])));
	const list = await new SharedFile(files, "data.json").update(
		(current) => new Map([...current, ["plugin:local", 1]]),
		() => true,
	);
	assert.deepEqual([...list.keys()], ["plugin:local", "plugin:remote"]);
});
void test("shared updates never write after stopping or over damaged data", async () => {
	const files = new Files();
	const store = new SharedFile(files, "data.json");
	files.content.set("data.json", formatList(new Map()));
	await assert.rejects(
		store.update(
			(list) => list,
			() => false,
		),
		Interrupted,
	);
	files.content.set("data.json", "<<<<<<< HEAD");
	await assert.rejects(
		store.update(
			(list) => list,
			() => true,
		),
		SyncError,
	);
	assert.deepEqual(files.writes, []);
});
void test("a missing shared file reads as empty and is created", async () => {
	const files = new Files();
	const store = new SharedFile(files, "data.json");
	assert.equal((await store.read()).size, 0);
	await store.update(
		() => new Map([["plugin:one", 1]]),
		() => true,
	);
	assert.deepEqual(await store.read(), new Map([["plugin:one", 1]]));
});
void test("device memory ignores version 1 data and damaged entries", () => {
	assert.equal(parseApplied(null).size, 0);
	assert.equal(
		parseApplied({
			initialized: true,
			sequence: 2,
			pending: [{ kind: "plugin", id: "gone", present: false, sequence: 1 }],
		}).size,
		0,
	);
	assert.deepEqual(
		parseApplied({ "plugin:a": 1, "plugin:../bad": 2, "plugin:b": "x", "plugin:c": -1 }),
		new Map([["plugin:a", 1]]),
	);
});
void test("devices converge and only remove what a user uninstalled", () => {
	let seed = 7;
	const random = (limit: number) => {
		seed = (seed * 1664525 + 1013904223) >>> 0;
		return Math.floor((seed / 2 ** 32) * limit);
	};
	const items = ["a", "b", "c", "private"].map((id) => key({ kind: "plugin", id }));
	for (let history = 0; history < 1000; history++) {
		const directory = new Set(items.slice(0, 3));
		const byUser = new Set<string>();
		const devices = Array.from({ length: 3 }, () => ({
			names: new Map(items.filter(() => random(2)).map((item) => [item, item])),
			applied: new Map() as List,
			list: new Map() as List,
		}));
		const check = (device: (typeof devices)[number], failures: boolean) => {
			const plan = reconcile(device.list, device.applied, { names: device.names, directory });
			device.list = plan.list;
			const applied = new Map(plan.applied);
			for (const action of plan.actions) {
				if (failures && !random(4)) continue;
				const item = key(action);
				if (action.present) device.names.set(item, item);
				else {
					assert.ok(byUser.has(item), `history ${history} removed ${item}`);
					device.names.delete(item);
				}
				applied.set(item, action.number);
			}
			device.applied = applied;
		};
		const sync = () => {
			const from = devices[random(3)]!;
			const to = devices[random(3)]!;
			// Alternate between merging and replacing the whole file.
			to.list =
				history % 2
					? parseList(`<<<<<<< a\n${formatList(from.list)}=======\n${formatList(to.list)}>>>>>>> b`)
					: from.list;
		};
		for (let step = 0; step < 40; step++) {
			const device = devices[random(3)]!;
			const item = items[random(4)]!;
			const event = random(20);
			if (event < 3) device.names.set(item, item);
			else if (event < 6 && device.names.delete(item)) {
				byUser.add(item);
				device.applied = uninstalled(item, device.applied, device.list);
			} else if (event === 6) device.list = new Map();
			else if (event === 7) directory.add("plugin:private");
			else if (event < 14) check(device, true);
			else sync();
		}
		for (let step = 0; step < 60; step++) {
			check(devices[step % 3]!, false);
			sync();
		}
		for (const device of devices) check(device, false);
		const listed = devices.map((d) => [...d.names.keys()].filter((i) => directory.has(i)).sort());
		assert.deepEqual(listed[1], listed[0], `history ${history}`);
		assert.deepEqual(listed[2], listed[0], `history ${history}`);
	}
});
