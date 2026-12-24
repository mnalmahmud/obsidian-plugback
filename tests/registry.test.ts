import assert from "node:assert/strict";
import test from "node:test";
import {
	Registry,
	PLUGINS_REGISTRY_URL,
	THEMES_REGISTRY_URL,
	parseSemver,
	compareSemver,
} from "../src/registry.ts";

function registry(mobile = false) {
	const replies = new Map<string, unknown>([
		[PLUGINS_REGISTRY_URL, [{ id: "one", repo: "owner/one" }]],
		[
			THEMES_REGISTRY_URL,
			[
				{
					name: "Minimal",
					repo: "owner/theme",
					author: "Author",
					branch: "stable",
				},
			],
		],
	]);
	const calls: string[] = [];
	let now = 0;
	const instance = new Registry({
		now: () => now,
		isMobile: mobile,
		supportsVersion: (value) => Number(value.split(".")[0]) < 2,
		fetchJson: (url) => {
			calls.push(url);
			const value = replies.get(url);
			return value instanceof Error ? Promise.reject(value) : Promise.resolve(value ?? null);
		},
	});
	return {
		instance,
		replies,
		calls,
		advance: () => {
			now += 31 * 60 * 1000;
		},
	};
}
const plugin = (version = "1.0.0", minAppVersion = "1.0.0", isDesktopOnly = false) => ({
	id: "one",
	name: "One",
	version,
	minAppVersion,
	isDesktopOnly,
});
void test("directory cache is reused, expires, and rejects invalid responses", async () => {
	const f = registry();
	const ids = async () => [...(await f.instance.directory("plugin")).keys()];
	await ids();
	assert.deepEqual(await ids(), ["one"]);
	assert.equal(f.calls.length, 1);
	f.advance();
	await ids();
	assert.equal(f.calls.length, 2);
	for (const raw of [[], {}, [{ id: "../bad", repo: "a/b" }], [{ id: "one", repo: "../bad" }]]) {
		f.advance();
		f.replies.set(PLUGINS_REGISTRY_URL, raw);
		await assert.rejects(ids());
	}
	f.replies.set(PLUGINS_REGISTRY_URL, [{ id: "one", repo: "owner/one" }, null]);
	assert.deepEqual(await ids(), ["one"]);
});
void test("plugin compatibility is checked against the selected release, not the branch manifest", async () => {
	const f = registry();
	f.replies.set("https://raw.githubusercontent.com/owner/one/HEAD/manifest.json", plugin("2.0.0"));
	f.replies.set(
		"https://github.com/owner/one/releases/download/2.0.0/manifest.json",
		plugin("2.0.0", "2.0.0"),
	);
	f.replies.set("https://raw.githubusercontent.com/owner/one/HEAD/versions.json", {
		"1.9.0": "1.0.0",
		"1.10.0": "1.0.0",
	});
	f.replies.set(
		"https://github.com/owner/one/releases/download/1.10.0/manifest.json",
		plugin("1.10.0"),
	);
	const result = await f.instance.resolve("plugin", "one");
	assert.ok(result.ok);
	assert.equal(result.tag, "1.10.0");
});
void test("mobile falls back past desktop-only releases and accepts v-prefixed tags", async () => {
	const f = registry(true);
	f.replies.set(
		"https://raw.githubusercontent.com/owner/one/HEAD/manifest.json",
		plugin("2.0.0", "1.0.0", true),
	);
	f.replies.set("https://raw.githubusercontent.com/owner/one/HEAD/versions.json", {
		"2.0.0": "1.0.0",
		"1.0.0": "1.0.0",
	});
	f.replies.set(
		"https://github.com/owner/one/releases/download/2.0.0/manifest.json",
		plugin("2.0.0", "1.0.0", true),
	);
	f.replies.set("https://github.com/owner/one/releases/download/v1.0.0/manifest.json", plugin());
	const result = await f.instance.resolve("plugin", "one");
	assert.ok(result.ok);
	assert.equal(result.tag, "v1.0.0");
});
void test("invalid metadata and identity mismatches are rejected before resolving releases", async () => {
	for (const kind of ["plugin", "theme"] as const) {
		const f = registry();
		const url =
			kind === "plugin"
				? "https://raw.githubusercontent.com/owner/one/HEAD/manifest.json"
				: "https://raw.githubusercontent.com/owner/theme/stable/manifest.json";
		const valid =
			kind === "plugin"
				? plugin()
				: { name: "Minimal", author: "A", version: "1.0.0", minAppVersion: "1.0.0" };
		const resolve = () =>
			kind === "plugin"
				? f.instance.resolve("plugin", "one")
				: f.instance.resolve("theme", "Minimal");
		f.replies.set(url, { ...valid, version: "invalid" });
		assert.deepEqual(await resolve(), {
			ok: false,
			reason: `The ${kind}’s information is invalid.`,
		});
		f.replies.set(url, { ...valid, [kind === "plugin" ? "id" : "name"]: "wrong" });
		assert.deepEqual(await resolve(), {
			ok: false,
			reason: `The ${kind}’s information identifies a different ${kind}.`,
		});
		assert.equal(
			f.calls.some((url) => url.includes("/releases/download/")),
			false,
		);
	}
});

void test("recorded versions are preferred without a branch lookup, with incompatible releases falling back", async () => {
	for (const kind of ["plugin", "theme"] as const) {
		const f = registry();
		const old =
			kind === "plugin"
				? plugin("0.9.0")
				: { name: "Minimal", author: "A", version: "0.9.0", minAppVersion: "1.0.0" };
		const current = { ...old, version: "1.0.0" };
		const release = `https://github.com/owner/${kind === "plugin" ? "one" : "theme"}/releases/download/0.9.0/manifest.json`;
		const branch =
			kind === "plugin"
				? "https://raw.githubusercontent.com/owner/one/HEAD/manifest.json"
				: "https://raw.githubusercontent.com/owner/theme/stable/manifest.json";
		f.replies.set(release, old);
		const resolve = () =>
			kind === "plugin"
				? f.instance.resolve("plugin", "one", "0.9.0")
				: f.instance.resolve("theme", "Minimal", "0.9.0");
		let result = await resolve();
		assert.ok(result.ok);
		assert.equal(result.tag, "0.9.0");
		assert.equal(f.calls.includes(branch), false);
		f.replies.set(release, { ...old, minAppVersion: "2.0.0" });
		f.replies.set(branch, current);
		f.replies.set(
			`https://github.com/owner/${kind === "plugin" ? "one" : "theme"}/releases/download/1.0.0/manifest.json`,
			current,
		);
		result = await resolve();
		assert.ok(result.ok);
		assert.equal(result.tag, "1.0.0");
	}
});

void test("unpublished versions, wrong identities, and mismatched release versions are rejected", async () => {
	const f = registry();
	f.replies.set("https://raw.githubusercontent.com/owner/one/HEAD/manifest.json", plugin());
	assert.equal((await f.instance.resolve("plugin", "one")).ok, false);
	f.advance();
	f.replies.set("https://github.com/owner/one/releases/download/1.0.0/manifest.json", {
		...plugin(),
		id: "wrong",
	});
	assert.equal((await f.instance.resolve("plugin", "one")).ok, false);
	f.advance();
	f.replies.set(
		"https://github.com/owner/one/releases/download/1.0.0/manifest.json",
		plugin("3.0.0"),
	);
	assert.equal((await f.instance.resolve("plugin", "one")).ok, false);
});
void test("a valid tagged-source manifest cannot override a mismatched plugin release attachment", async () => {
	const f = registry();
	f.replies.set("https://raw.githubusercontent.com/owner/one/HEAD/manifest.json", plugin());
	f.replies.set("https://github.com/owner/one/releases/download/1.0.0/manifest.json", {
		...plugin(),
		id: "wrong",
	});
	f.replies.set("https://raw.githubusercontent.com/owner/one/1.0.0/manifest.json", plugin());
	f.replies.set("https://raw.githubusercontent.com/owner/one/v1.0.0/manifest.json", plugin());
	assert.equal((await f.instance.resolve("plugin", "one")).ok, false);
});
void test("themes support branch distribution and compatible older releases", async () => {
	const f = registry();
	const url = "https://raw.githubusercontent.com/owner/theme/stable/manifest.json";
	f.replies.set(url, {
		name: "Minimal",
		author: "A",
		version: "1.0.0",
		minAppVersion: "1.0.0",
	});
	let result = await f.instance.resolve("theme", "Minimal");
	assert.ok(result.ok);
	assert.equal(result.branch, "stable");
	f.replies.set(url, {
		name: "Minimal",
		author: "A",
		version: "2.0.0",
		minAppVersion: "2.0.0",
	});
	f.replies.set("https://raw.githubusercontent.com/owner/theme/stable/versions.json", {
		"1.0.0": "1.0.0",
	});
	f.replies.set("https://github.com/owner/theme/releases/download/1.0.0/manifest.json", {
		name: "Minimal",
		author: "A",
		version: "1.0.0",
		minAppVersion: "1.0.0",
	});
	result = await f.instance.resolve("theme", "Minimal");
	assert.ok(result.ok);
	assert.equal(result.tag, "1.0.0");
});
void test("version ordering handles numeric components and prereleases", () => {
	for (const [low, high] of [
		["1.9.0", "1.10.0"],
		["1.0.0-beta.2", "1.0.0-beta.10"],
		["1.0.0-rc.1", "1.0.0"],
	]) {
		assert.ok(compareSemver(parseSemver(low!)!, parseSemver(high!)!) < 0);
	}
	assert.equal(parseSemver("garbage"), null);
});

function desktopOnly() {
	const f = registry(true);
	const versions = ["2.0.0", "1.1.0", "1.0.0"];
	f.replies.set(
		"https://raw.githubusercontent.com/owner/one/HEAD/manifest.json",
		plugin("2.0.0", "1.0.0", true),
	);
	f.replies.set(
		"https://raw.githubusercontent.com/owner/one/HEAD/versions.json",
		Object.fromEntries(versions.map((version) => [version, "1.0.0"])),
	);
	for (const version of versions)
		f.replies.set(
			`https://github.com/owner/one/releases/download/${version}/manifest.json`,
			plugin(version, "1.0.0", true),
		);
	return f;
}
void test("an incompatible plugin is not looked up again until the cache expires", async () => {
	const f = desktopOnly();
	const first = await f.instance.resolve("plugin", "one");
	assert.equal(first.ok, false);
	assert.equal("unavailable" in first && first.unavailable, true);
	const before = f.calls.length;
	assert.deepEqual(await f.instance.resolve("plugin", "one"), first);
	assert.equal(f.calls.length, before);
	f.advance();
	f.replies.set("https://raw.githubusercontent.com/owner/one/HEAD/manifest.json", plugin());
	f.replies.set(
		"https://github.com/owner/one/releases/download/1.0.0/manifest.json",
		plugin("1.0.0"),
	);
	assert.equal((await f.instance.resolve("plugin", "one")).ok, true);
});
void test("a lookup with failed requests is retried instead of remembered", async () => {
	for (const url of [
		"https://github.com/owner/one/releases/download/1.1.0/manifest.json",
		"https://raw.githubusercontent.com/owner/one/HEAD/versions.json",
	]) {
		const f = desktopOnly();
		f.replies.set(url, new Error("Connection reset"));
		const first = await f.instance.resolve("plugin", "one");
		assert.equal(first.ok, false);
		assert.equal("unavailable" in first && !!first.unavailable, false);
		const before = f.calls.length;
		await f.instance.resolve("plugin", "one");
		assert.ok(f.calls.length > before);
	}
});
void test("a theme without a manifest is reported as an old format", async () => {
	const f = registry();
	assert.deepEqual(await f.instance.resolve("theme", "Minimal"), {
		ok: false,
		reason: "This theme has no manifest. Plugback can’t sync themes in the old format.",
	});
});
