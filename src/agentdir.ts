import { existsSync, lstatSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync, cpSync, unlinkSync } from "node:fs";
import { join, relative, resolve as resolvePath, sep } from "node:path";
import { Effect, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { run } from "./proc.ts";
import type { Limiter } from "./proxy.ts";
import { type Tree, writeTreeSync } from "./tree.ts";
import { exists, type FsError, fsTry, mkdirpSync, parseJson, readText, rmrf, rmrfSync, sha256, writeJsonSync } from "./util.ts";

export const STATE_DIR_NAME = "pi-autotune";
export const BEGIN = "<!-- pi-autotune:begin -->";
export const END = "<!-- pi-autotune:end -->";

/** An object with these keys, keeping every other key as it is (the file is written back). */
const Open = <F extends Schema.Struct.Fields>(fields: F) => Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]);

/** The part of pi's models.json that the limiter rewrites. */
const ModelsFile = Open({
	providers: Schema.optionalKey(
		Schema.Record(
			Schema.String,
			Open({ baseUrl: Schema.optionalKey(Schema.String), models: Schema.optionalKey(Schema.Array(Open({ baseUrl: Schema.optionalKey(Schema.String) }))) }),
		),
	),
});

/** pi's settings.json: any object. */
const SettingsFile = Schema.Record(Schema.String, Schema.Unknown);

/** A file of the user's pi config does not decode, so its copies cannot be made. */
export class PiConfigInvalid extends Schema.TaggedError<PiConfigInvalid>()("PiConfigInvalid", { file: Schema.String, issue: Schema.String }) {
	override get message() {
		return `${this.file} is not valid: ${this.issue}`;
	}
}

const PI_CONFIG_FILES: ReadonlyArray<readonly [string, Schema.ConstraintDecoder<unknown>]> = [
	["models.json", ModelsFile],
	["settings.json", SettingsFile],
];

/** Check the pi config files that copies of `dir` rewrite: models.json and settings.json. */
export const checkPiConfig = (dir: string): Effect.Effect<void, PiConfigInvalid | FsError> =>
	Effect.forEach(PI_CONFIG_FILES, ([name, schema]) =>
		Effect.gen(function* () {
			const file = join(dir, name);
			if (!(yield* exists(file))) return;
			const text = yield* readText(file);
			yield* Schema.decodeUnknownEffect(schema)(parseJson(text)).pipe(Effect.mapError((e) => new PiConfigInvalid({ file, issue: e.message })));
		}),
	).pipe(Effect.asVoid);

/** A pi config file that `checkPiConfig` passed when the job started; null when it is missing. */
const readChecked = <S extends Schema.ConstraintDecoder<unknown>>(file: string, schema: S): Effect.Effect<S["Type"] | null, FsError> =>
	Effect.gen(function* () {
		if (!(yield* exists(file))) return null;
		const text = yield* readText(file);
		return yield* Schema.decodeUnknownEffect(schema)(parseJson(text)).pipe(Effect.orDie);
	});

/** Entries of the real agent dir that never go into a copy. */
const SKIP = (name: string) => name === "sessions" || name === "auth.json" || name === STATE_DIR_NAME || /\.bak/.test(name) || name === ".DS_Store";

const cloneDir = (src: string, dst: string, allowHardlinks: boolean): Effect.Effect<void, FsError, ChildProcessSpawner> =>
	Effect.gen(function* () {
		// Copy-on-write when the filesystem supports it (btrfs, xfs, APFS): near-free and safe.
		const attempts: Array<[string, string[]]> =
			process.platform === "darwin"
				? [
						["cp", ["-ac", src, dst]],
						["cp", ["-a", src, dst]],
					]
				: [["cp", ["-a", "--reflink=always", src, dst]]];
		if (allowHardlinks && process.platform !== "darwin") attempts.push(["cp", ["-al", src, dst]]);
		for (const [cmd, args] of attempts) {
			const r = yield* run(cmd, args, { timeoutMs: 600_000 });
			if (r.code === 0) return;
			yield* rmrf(dst);
		}
		yield* fsTry(() => cpSync(src, dst, { recursive: true, verbatimSymlinks: true }));
	});

/** Remove the overlay this tool installed earlier, so candidates replace it instead of stacking. */
export const stripOwned = (dir: string, owned: Tree): Effect.Effect<void, FsError> => fsTry(() => stripOwnedSync(dir, owned));

function stripOwnedSync(dir: string, owned: Tree): void {
	const ap = join(dir, "APPEND_SYSTEM.md");
	if (existsSync(ap)) {
		const cur = readFileSync(ap, "utf8");
		const re = new RegExp(`\\n*${BEGIN}[\\s\\S]*?${END}\\n?`, "g");
		const next = cur.replace(re, "\n").replace(/\n{3,}/g, "\n\n");
		if (next !== cur) {
			if (next.trim()) writeFileSync(ap, next.replace(/^\n+/, ""));
			else unlinkSync(ap);
		}
	}
	const skillDirs = new Set<string>();
	for (const rel of Object.keys(owned)) {
		if (rel === "APPEND_SYSTEM.md") continue;
		const m = /^skills\/([^/]+)\//.exec(rel);
		if (m) skillDirs.add(m[1]);
		else rmrfSync(join(dir, rel));
	}
	for (const s of skillDirs) rmrfSync(join(dir, "skills", s));
}

/**
 * Overlay paths that cannot be placed in `dir`: a file, or a skill folder, that is already
 * there and is not part of `owned` (which is removed first). APPEND_SYSTEM.md is merged into,
 * so it never conflicts. Skill folders are reported as `skills/<name>`.
 */
export const conflicts = (dir: string, overlay: Tree, owned: Tree): Effect.Effect<string[]> => Effect.sync(() => conflictsSync(dir, overlay, owned));

function conflictsSync(dir: string, overlay: Tree, owned: Tree): string[] {
	const skillOf = (rel: string) => /^skills\/([^/]+)\//.exec(rel)?.[1];
	const ownedSkills = new Set(Object.keys(owned).map(skillOf));
	const out = new Set<string>();
	for (const rel of Object.keys(overlay)) {
		if (rel === "APPEND_SYSTEM.md") continue;
		const skill = skillOf(rel);
		const unit = skill ? `skills/${skill}` : rel;
		const replaced = skill ? ownedSkills.has(skill) : rel in owned;
		if (!replaced && existsSync(join(dir, unit))) out.add(unit);
	}
	return [...out].sort();
}

/**
 * Add an overlay exactly as a real install would: APPEND_SYSTEM.md gets a marked block. Callers
 * check `conflicts` first, so an overlay that would overwrite a file is a defect.
 */
export const applyOverlay = (dir: string, overlay: Tree): Effect.Effect<void, FsError> =>
	Effect.suspend(() => {
		const clash = conflictsSync(dir, overlay, {});
		if (clash.length) return Effect.die(new Error(`overlay would overwrite existing files: ${clash.join(", ")}`));
		return fsTry(() => applyOverlaySync(dir, overlay));
	});

function applyOverlaySync(dir: string, overlay: Tree): void {
	for (const [rel, text] of Object.entries(overlay)) {
		if (rel === "APPEND_SYSTEM.md") {
			if (!text.trim()) continue;
			const p = join(dir, rel);
			const cur = existsSync(p) ? readFileSync(p, "utf8") : "";
			writeFileSync(p, `${cur.trim() ? `${cur.trimEnd()}\n\n` : ""}${BEGIN}\n${text.trim()}\n${END}\n`);
		} else writeTreeSync({ [rel]: text }, dir);
	}
}

/** One frozen copy of the user's real config per job, minus sessions, credentials and our own overlay. */
export const snapshot = (realDir: string, dst: string, owned: Tree): Effect.Effect<void, FsError, ChildProcessSpawner> =>
	Effect.gen(function* () {
		if (existsSync(join(dst, ".complete"))) return;
		const dirs = yield* fsTry(() => {
			rmrfSync(dst);
			mkdirpSync(dst);
			const out: string[] = [];
			for (const name of readdirSync(realDir)) {
				if (SKIP(name)) continue;
				const src = join(realDir, name);
				const lst = lstatSync(src);
				if (lst.isSymbolicLink() || lst.isFile()) cpSync(src, join(dst, name), { verbatimSymlinks: true });
				else out.push(name);
			}
			return out;
		});
		for (const name of dirs) yield* cloneDir(join(realDir, name), join(dst, name), false);
		yield* fsTry(() => {
			stripOwnedSync(dst, owned);
			writeFileSync(join(dst, ".complete"), new Date().toISOString());
		});
	});

export interface Route {
	provider: string;
	baseUrl: string;
}

/** Point every provider base URL in this copy's models.json at the limiter. */
export const routeModels = (dir: string, runId: string, limiter: Limiter, extra: Route[]): Effect.Effect<void, FsError> =>
	Effect.gen(function* () {
		const p = join(dir, "models.json");
		const cfg = (yield* readChecked(p, ModelsFile)) ?? {};
		const via = (prov: string, url: string) => limiter.baseUrlFor(runId, prov, url);
		const providers: Record<string, Record<string, unknown> & { baseUrl?: string }> = {};
		for (const [prov, pc] of Object.entries(cfg.providers ?? {}))
			providers[prov] = {
				...pc,
				...(pc.baseUrl ? { baseUrl: via(prov, pc.baseUrl) } : {}),
				...(pc.models ? { models: pc.models.map((m) => (m.baseUrl ? { ...m, baseUrl: via(prov, m.baseUrl) } : m)) } : {}),
			};
		for (const r of extra) if (!providers[r.provider]?.baseUrl) providers[r.provider] = { ...providers[r.provider], baseUrl: via(r.provider, r.baseUrl) };
		yield* fsTry(() => {
			if (existsSync(p)) unlinkSync(p); // the copy may be a reflink/hardlink: never write through
			writeFileSync(p, JSON.stringify({ ...cfg, providers }, null, 1));
		});
	});

/** The user's real pi + one overlay, for one worker run. */
export const makeProbeAgent = (
	snap: string,
	dst: string,
	realDir: string,
	overlay: Tree,
	route: (dir: string) => Effect.Effect<void, FsError>,
): Effect.Effect<void, FsError, ChildProcessSpawner> =>
	Effect.gen(function* () {
		yield* rmrf(dst);
		yield* cloneDir(snap, dst, true);
		yield* fsTry(() => {
			rmrfSync(join(dst, ".complete"));
			// Top-level files (settings.json, models.json, APPEND_SYSTEM.md, ...) may be rewritten by
			// pi or by us: break any hardlink to the snapshot so one run cannot affect the next.
			for (const f of readdirSync(dst)) {
				const p = join(dst, f);
				const st = lstatSync(p);
				if (st.isFile() && st.nlink > 1) {
					const text = readFileSync(p);
					unlinkSync(p);
					writeFileSync(p, text);
				}
			}
			if (existsSync(join(realDir, "auth.json"))) symlinkSync(join(realDir, "auth.json"), join(dst, "auth.json"));
		});
		yield* absolutizeLocalPaths(dst, realDir);
		yield* applyOverlay(dst, overlay);
		yield* route(dst);
	});

/** The improver's pi: a minimal config with only the improver model. */
export const makeEditorAgent = (
	dst: string,
	realDir: string,
	model: string,
	route: (dir: string) => Effect.Effect<void, FsError>,
): Effect.Effect<void, FsError> =>
	Effect.andThen(
		fsTry(() => {
			rmrfSync(dst);
			mkdirpSync(dst);
			if (existsSync(join(realDir, "models.json"))) cpSync(join(realDir, "models.json"), join(dst, "models.json"));
			if (existsSync(join(realDir, "auth.json"))) symlinkSync(join(realDir, "auth.json"), join(dst, "auth.json"));
			const [provider, ...rest] = model.split("/");
			writeJsonSync(join(dst, "settings.json"), { defaultProvider: provider, defaultModel: rest.join("/") });
		}),
		route(dst),
	);

/** Content hash of the real config (minus sessions and our state), to show runs never wrote to it. */
export const configHash = (realDir: string): Effect.Effect<Record<string, string>, FsError> => fsTry(() => configHashSync(realDir));

function configHashSync(realDir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (d: string) => {
		for (const name of readdirSync(d)) {
			const p = join(d, name);
			const rel = relative(realDir, p).split(sep).join("/");
			if (rel === "sessions" || rel === STATE_DIR_NAME || rel === "npm" || rel === "cache" || rel === "tmp" || rel === "models-store.json") continue; // pi-managed caches
			const st = lstatSync(p);
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) walk(p);
			else if (st.isFile() && statSync(p).size < 50_000_000) out[rel] = sha256(readFileSync(p)).slice(0, 16);
		}
	};
	walk(realDir);
	return out;
}

/**
 * settings.json may list local packages/extensions by a path relative to the settings file.
 * In a copy that path points somewhere else, so make it absolute against the real dir.
 */
export const absolutizeLocalPaths = (dir: string, realDir: string): Effect.Effect<void, FsError> =>
	Effect.gen(function* () {
		const p = join(dir, "settings.json");
		const s = yield* readChecked(p, SettingsFile);
		if (!s) return;
		let changed = false;
		const fix = (v: unknown): unknown => {
			if (typeof v === "string" && (v.startsWith("./") || v.startsWith("../"))) {
				changed = true;
				return resolvePath(realDir, v);
			}
			if (v && typeof v === "object" && !Array.isArray(v) && "source" in v && typeof v.source === "string") return { ...v, source: fix(v.source) };
			return v;
		};
		const next: Record<string, unknown> = { ...s };
		for (const k of ["packages", "extensions", "skills", "prompts", "themes"]) {
			const list = s[k];
			if (Array.isArray(list)) next[k] = list.map(fix);
		}
		if (!changed) return;
		yield* fsTry(() => {
			unlinkSync(p);
			writeFileSync(p, JSON.stringify(next, null, 2));
		});
	});
