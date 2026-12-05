import { copyFileSync, existsSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect, Schema } from "effect";
import { applyOverlay, conflicts, stripOwned } from "./agentdir.ts";
import { type Installed, InstalledFile, loadInstalled, type Paths } from "./config.ts";
import type { Tree } from "./tree.ts";
import { type FsError, fsTry, mkdirpSync, readJsonAs, rmrf, stamp, writeJson, writeJsonSync } from "./util.ts";

/** A backup's manifest.json. */
const BackupManifest = Schema.Struct({
	created: Schema.String,
	/** rel path -> whether it existed before the change (and so has a copy under files/). */
	files: Schema.Record(Schema.String, Schema.Boolean),
	/** Folders the change created, deepest first. Missing in backups made by 0.1.0. */
	dirs: Schema.optionalKey(Schema.Array(Schema.String)),
	previous: Schema.NullOr(InstalledFile),
});
interface BackupManifest extends Schema.Schema.Type<typeof BackupManifest> {}

/** The overlay would replace files that /learn did not install; nothing was changed. */
export class InstallBlocked extends Schema.TaggedError<InstallBlocked>()("InstallBlocked", { paths: Schema.Array(Schema.String) }) {
	override get message() {
		return `Not applied: your pi already has ${this.paths.join(", ")}, which /learn did not install. Nothing was changed.`;
	}
}

function touchedPaths(...trees: Tree[]): string[] {
	const s = new Set<string>(["APPEND_SYSTEM.md"]);
	for (const t of trees) for (const k of Object.keys(t)) s.add(k);
	return [...s].sort();
}

/**
 * For a backup that recorded no folders: every folder on the way to a touched file, deepest
 * first. Undo then removes those that are empty, including any that existed before the install.
 */
function legacyDirs(files: Record<string, boolean>): string[] {
	const out = new Set<string>();
	for (const rel of Object.keys(files)) for (let d = dirname(rel); d !== "."; d = dirname(d)) out.add(d);
	return byDepth([...out]);
}

const byDepth = (dirs: string[]) => dirs.sort((a, b) => b.split("/").length - a.split("/").length || a.localeCompare(b));

/** The folders on the way to `rels` that do not exist in `root`, deepest first. */
function missingDirs(root: string, rels: string[]): string[] {
	const out = new Set<string>();
	for (const rel of rels) for (let d = dirname(rel); d !== "." && !existsSync(join(root, d)); d = dirname(d)) out.add(d);
	return byDepth([...out]);
}

/**
 * Replace what was applied before with `overlay`. Everything touched is backed up first.
 * Fails with InstallBlocked, before it changes anything, when the overlay would replace files
 * /learn did not install.
 */
export const install = (p: Paths, overlay: Tree, job: string): Effect.Effect<Installed, InstallBlocked | FsError> =>
	Effect.gen(function* () {
		const prev = yield* loadInstalled(p);
		const clash = yield* conflicts(p.agentDir, overlay, prev?.overlay ?? {});
		if (clash.length) return yield* new InstallBlocked({ paths: clash });
		const backup = yield* fsTry(() => {
			let backup = join(p.state, "backups", stamp());
			for (let i = 2; existsSync(backup); i++) backup = join(p.state, "backups", `${stamp()}-${i}`);
			const files: Record<string, boolean> = {};
			for (const rel of touchedPaths(prev?.overlay ?? {}, overlay)) {
				const src = join(p.agentDir, rel);
				files[rel] = existsSync(src);
				if (files[rel]) {
					mkdirpSync(dirname(join(backup, "files", rel)));
					copyFileSync(src, join(backup, "files", rel));
				}
			}
			const manifest: BackupManifest = { created: new Date().toISOString(), files, dirs: missingDirs(p.agentDir, Object.keys(overlay)), previous: prev };
			writeJsonSync(join(backup, "manifest.json"), manifest);
			return backup;
		});
		yield* stripOwned(p.agentDir, prev?.overlay ?? {});
		yield* applyOverlay(p.agentDir, overlay);
		const inst: Installed = { overlay, installedAt: new Date().toISOString(), job, backup };
		yield* writeJson(join(p.state, "installed.json"), inst);
		return inst;
	});

/** Put every file back exactly as it was before the last install, and remove the folders it created. */
export const undo = (p: Paths): Effect.Effect<string, FsError> =>
	Effect.gen(function* () {
		const cur = yield* loadInstalled(p);
		if (!cur) return "Nothing to undo: no change has been applied yet.";
		const m = yield* readJsonAs(Schema.NullOr(BackupManifest), join(cur.backup, "manifest.json"), null);
		if (!m) return `Backup not found at ${cur.backup}; nothing changed.`;
		yield* stripOwned(p.agentDir, cur.overlay);
		// APPEND_SYSTEM.md may hold the user's own text, edited since the install: only our marked
		// block is swapped back, never the whole file.
		const prevAlways = m.previous?.overlay["APPEND_SYSTEM.md"];
		if (prevAlways?.trim()) yield* applyOverlay(p.agentDir, { "APPEND_SYSTEM.md": prevAlways });
		yield* fsTry(() => {
			for (const [rel, existed] of Object.entries(m.files)) {
				if (rel === "APPEND_SYSTEM.md") continue;
				const dst = join(p.agentDir, rel);
				if (existed) {
					mkdirpSync(dirname(dst));
					copyFileSync(join(cur.backup, "files", rel), dst);
				} else if (existsSync(dst)) unlinkSync(dst);
			}
			for (const rel of m.dirs ?? legacyDirs(m.files)) {
				const d = join(p.agentDir, rel);
				if (existsSync(d) && !readdirSync(d).length) rmdirSync(d);
			}
		});
		if (m.previous) yield* writeJson(join(p.state, "installed.json"), m.previous);
		else yield* rmrf(join(p.state, "installed.json"));
		return `Restored ${Object.keys(m.files).length} path(s) from ${cur.backup}.`;
	});
