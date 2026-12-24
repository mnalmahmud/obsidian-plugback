import { isValidPluginId, isValidThemeName, SyncError, type Kind } from "./data.ts";

export const PLUGINS_REGISTRY_URL =
	"https://raw.githubusercontent.com/obsidianmd/obsidian-releases/HEAD/community-plugins.json";
export const THEMES_REGISTRY_URL =
	"https://raw.githubusercontent.com/obsidianmd/obsidian-releases/HEAD/community-css-themes.json";
const TTL = 30 * 60 * 1000;
interface RegistryDeps {
	/** Resolve to null when the file doesn’t exist; reject when the request fails. */
	fetchJson(url: string): Promise<unknown>;
	isMobile: boolean;
	supportsVersion(version: string): boolean;
	now(): number;
}
interface Semver {
	major: number;
	minor: number;
	patch: number;
	prerelease: (number | string)[] | null;
}
export function parseSemver(input: string): Semver | null {
	if (typeof input !== "string" || input.length > 64) {
		return null;
	}
	const match =
		/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
			input,
		);
	if (!match) {
		return null;
	}
	const numbers = [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
	if (!numbers.every(Number.isSafeInteger)) {
		return null;
	}
	return {
		major: numbers[0]!,
		minor: numbers[1]!,
		patch: numbers[2]!,
		prerelease: match[4] ? match[4].split(".").map((v) => (/^\d+$/.test(v) ? Number(v) : v)) : null,
	};
}
export function compareSemver(a: Semver, b: Semver): number {
	for (const part of ["major", "minor", "patch"] as const) {
		if (a[part] !== b[part]) {
			return a[part] - b[part];
		}
	}
	if (!a.prerelease) {
		return b.prerelease ? 1 : 0;
	}
	if (!b.prerelease) {
		return -1;
	}
	for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
		const left = a.prerelease[i];
		const right = b.prerelease[i];
		if (left === undefined) {
			return -1;
		}
		if (right === undefined) {
			return 1;
		}
		if (left === right) {
			continue;
		}
		if (typeof left === "number" && typeof right === "number") {
			return left - right;
		}
		if (typeof left === "number") {
			return -1;
		}
		if (typeof right === "number") {
			return 1;
		}
		return left < right ? -1 : 1;
	}
	return 0;
}
/** Accept slash-separated names that are safe to place in a URL. */
function isValidPath(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(value) &&
		value.split("/").every((part) => part !== "." && part !== "..")
	);
}
interface Manifest {
	version: string;
	minAppVersion: string;
	name: string;
	author?: string;
	description?: string;
	id?: string;
	isDesktopOnly?: boolean;
}
function manifest(raw: unknown, kind: Kind): Manifest | null {
	if (!raw || typeof raw !== "object") {
		return null;
	}
	const value = raw as Record<string, unknown>;
	if (
		typeof value.version !== "string" ||
		!parseSemver(value.version) ||
		!/^[0-9A-Za-z.+-]{1,64}$/.test(value.version)
	) {
		return null;
	}
	if (
		typeof value.minAppVersion !== "string" ||
		!/^\d+(?:\.\d+){0,3}$/.test(value.minAppVersion) ||
		typeof value.name !== "string"
	) {
		return null;
	}
	if (kind === "plugin" ? !isValidPluginId(value.id) : !isValidThemeName(value.name)) {
		return null;
	}
	if (value.isDesktopOnly !== undefined && typeof value.isDesktopOnly !== "boolean") {
		return null;
	}
	if (kind === "theme" && typeof value.author !== "string") {
		return null;
	}
	return value as unknown as Manifest;
}
function tags(version: string): string[] {
	return [...new Set([version, version.startsWith("v") ? version.slice(1) : `v${version}`])];
}
function clean(version: string): string {
	return version.replace(/^v/, "");
}
interface Entry {
	repo: string;
	author: string;
	branch?: string;
	legacy: boolean;
}
interface Release {
	manifest: Manifest;
	tag: string;
}
interface Failure {
	ok: false;
	reason: string;
	/** The plugin only works on desktop and this is a mobile device. */
	unavailable?: boolean;
}
interface Lookup extends Entry {
	kind: Kind;
	id: string;
	/** Some requests failed, so a missing release may still exist. */
	incomplete: boolean;
}
function matches({ kind, id }: Lookup, value: Manifest): boolean {
	return (kind === "plugin" ? value.id : value.name) === id;
}
export class Registry {
	private readonly cache = new Map<Kind, { at: number; entries: Map<string, Entry> }>();
	private readonly incompatible = new Map<string, { at: number; failure: Failure }>();
	private readonly deps: RegistryDeps;
	constructor(deps: RegistryDeps) {
		this.deps = deps;
	}
	async directory(kind: Kind): Promise<ReadonlyMap<string, Entry>> {
		const cache = this.cache.get(kind);
		if (cache && this.deps.now() - cache.at < TTL) return cache.entries;
		const raw = await this.deps.fetchJson(
			kind === "plugin" ? PLUGINS_REGISTRY_URL : THEMES_REGISTRY_URL,
		);
		if (!Array.isArray(raw))
			throw new SyncError("failed", `Couldn’t read the community ${kind} directory.`);
		const valid = kind === "plugin" ? isValidPluginId : isValidThemeName;
		const entries = new Map<string, Entry>();
		for (const item of raw as (Record<string, unknown> | null)[]) {
			const id = kind === "plugin" ? item?.id : item?.name;
			if (!item || !valid(id) || !isValidPath(item.repo) || item.repo.split("/").length !== 2)
				continue;
			entries.set(id, {
				repo: item.repo,
				author: typeof item.author === "string" ? item.author : "",
				branch: isValidPath(item.branch) ? item.branch : undefined,
				legacy: item.legacy === true,
			});
		}
		if (!entries.size)
			throw new SyncError("failed", `The community ${kind} directory has no valid entries.`);
		this.cache.set(kind, { at: this.deps.now(), entries });
		return entries;
	}
	private compatible(value: Manifest): boolean {
		return (
			this.deps.supportsVersion(value.minAppVersion) && !(this.deps.isMobile && value.isDesktopOnly)
		);
	}
	private async release(lookup: Lookup, version: string): Promise<Release | null> {
		const { kind, repo } = lookup;
		if (!parseSemver(version) || !/^[0-9A-Za-z.+-]{1,64}$/.test(version)) return null;
		for (const tag of tags(version)) {
			const urls = [`https://github.com/${repo}/releases/download/${tag}/manifest.json`];
			if (kind === "theme")
				urls.push(`https://raw.githubusercontent.com/${repo}/${tag}/manifest.json`);
			for (const url of urls) {
				try {
					const value = manifest(await this.deps.fetchJson(url), kind);
					if (value && matches(lookup, value) && clean(value.version) === clean(version))
						return { manifest: value, tag };
				} catch {
					// Try the alternate tag or distribution URL.
					lookup.incomplete = true;
				}
			}
		}
		return null;
	}
	private async older(lookup: Lookup, source: string): Promise<Release | null> {
		let raw: unknown;
		try {
			raw = await this.deps.fetchJson(`${source}/versions.json`);
		} catch {
			lookup.incomplete = true;
			return null;
		}
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
		const versions = Object.entries(raw)
			.filter(
				([, min]) =>
					typeof min === "string" &&
					/^\d+(?:\.\d+){0,3}$/.test(min) &&
					this.deps.supportsVersion(min),
			)
			.flatMap(([version]) => {
				const parsed = parseSemver(version);
				return parsed ? [{ version, parsed }] : [];
			})
			.sort((a, b) => compareSemver(b.parsed, a.parsed));
		for (const { version } of versions) {
			const result = await this.release(lookup, version);
			if (result && this.compatible(result.manifest)) return result;
		}
		return null;
	}
	async resolve(
		kind: Kind,
		id: string,
		preferredVersion?: string,
	): Promise<(Release & Entry & { ok: true }) | Failure> {
		const fail = (reason: string): Failure => ({ ok: false, reason });
		const entry = (await this.directory(kind)).get(id);
		if (!entry) return fail(`This ${kind} isn’t in the community ${kind} directory.`);
		if (entry.legacy)
			return fail("This theme is marked as incompatible with current versions of Obsidian.");
		const request = `${kind}:${id}:${preferredVersion ?? ""}`;
		const known = this.incompatible.get(request);
		if (known && this.deps.now() - known.at < TTL) return known.failure;

		const lookup: Lookup = { ...entry, kind, id, incomplete: false };
		const found = (release: Release) => ({ ok: true as const, ...entry, ...release });
		if (preferredVersion !== undefined) {
			const preferred = await this.release(lookup, preferredVersion);
			if (preferred && this.compatible(preferred.manifest)) return found(preferred);
		}
		const source = `https://raw.githubusercontent.com/${entry.repo}/${entry.branch ?? "HEAD"}`;
		const raw = await this.deps.fetchJson(`${source}/manifest.json`);
		if (raw === null && kind === "theme")
			return fail("This theme has no manifest. Plugback can’t sync themes in the old format.");
		const latest = manifest(raw, kind);
		if (!latest) return fail(`The ${kind}’s information is invalid.`);
		if (!matches(lookup, latest))
			return fail(`The ${kind}’s information identifies a different ${kind}.`);
		const published = await this.release(lookup, latest.version);
		if (published && this.compatible(published.manifest)) return found(published);
		if (!published && kind === "theme" && this.compatible(latest))
			return found({ manifest: latest, tag: latest.version });
		const older = await this.older(lookup, source);
		if (older) return found(older);
		const failure = fail(`No compatible version of this ${kind} is available for this device.`);
		if (lookup.incomplete) return failure;
		if (this.deps.isMobile && latest.isDesktopOnly) {
			failure.reason = "This plugin is only available on desktop.";
			failure.unavailable = true;
		}
		this.incompatible.set(request, { at: this.deps.now(), failure });
		return failure;
	}
}
