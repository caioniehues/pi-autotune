import { constants, copyFileSync, existsSync, lstatSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Effect, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { run } from "./proc.ts";
import type { SessionRecord } from "./tasks.ts";
import { exists, type FsError, fsTry, mkdirpSync, readJsonAs, rmrfSync, writeJsonSync } from "./util.ts";

/*
 * The starting state of a session's working directory, so /learn can replay the work from
 * where it began. Taken at the start of every new session (cheap: copy-on-write where the
 * filesystem supports it). For sessions that started before this existed, it is rebuilt from
 * file creation times and the session's own edits.
 */

/** Directories that are environment, not work: never copied, never diffed. */
export const HEAVY =
	/(^|\/)(\.git|node_modules|\.venv|venv|env|__pycache__|\.cache|\.pytest_cache|\.mypy_cache|\.tox|\.next|dist|build|target|\.gradle|\.idea|\.vscode)(\/|$)/;
const MAX_BYTES = 200 * 1024 * 1024;
const MAX_FILES = 20_000;

/** The session's starting state cannot be rebuilt, so /learn has nothing to replay. */
export class SessionUnreplayable extends Schema.TaggedError<SessionUnreplayable>()("SessionUnreplayable", { reason: Schema.String }) {
	override get message() {
		return this.reason;
	}
}

/** A snapshot's meta.json. */
const SnapMeta = Schema.Struct({
	sessionId: Schema.String,
	cwd: Schema.String,
	started: Schema.String,
	kind: Schema.Literals(["git", "dir"]),
	/** git: repository root, commit, and the cwd relative to the root */
	root: Schema.optionalKey(Schema.String),
	head: Schema.optionalKey(Schema.String),
	sub: Schema.optionalKey(Schema.String),
	/** dir: true when rebuilt after the fact rather than captured at the start */
	reconstructed: Schema.optionalKey(Schema.Boolean),
	notes: Schema.Array(Schema.String),
});
export interface SnapMeta extends Schema.Schema.Type<typeof SnapMeta> {}

export function snapDir(work: string, sessionId: string): string {
	return join(work, "snapshots", sessionId.replace(/[^A-Za-z0-9_.-]/g, "_"));
}

export const loadSnap = (work: string, sessionId: string): Effect.Effect<SnapMeta | null> => {
	const d = snapDir(work, sessionId);
	return Effect.flatMap(exists(join(d, ".complete")), (done) =>
		done ? readJsonAs(Schema.NullOr(SnapMeta), join(d, "meta.json"), null) : Effect.succeed(null),
	);
};

function unsuitable(cwd: string): string | null {
	const c = resolve(cwd);
	if (c === "/" || c === resolve(homedir())) return "the session ran in your home directory; there is no project folder to replay";
	return null;
}

function walk(root: string, visit: (rel: string, abs: string) => boolean | void): void {
	const go = (d: string) => {
		for (const n of readdirSync(d)) {
			const abs = join(d, n);
			const rel = relative(root, abs).split(sep).join("/");
			if (HEAVY.test(rel)) continue;
			const st = lstatSync(abs);
			if (st.isDirectory()) go(abs);
			else if (st.isFile() && visit(rel, abs) === false) throw new StopWalk();
		}
	};
	try {
		go(root);
	} catch (e) {
		if (!(e instanceof StopWalk)) throw e;
	}
}
class StopWalk extends Error {}

function copyIn(abs: string, dst: string): void {
	mkdirpSync(dirname(dst));
	copyFileSync(abs, dst, constants.COPYFILE_FICLONE); // reflink when possible, copy otherwise
}

const gitInfo = (cwd: string): Effect.Effect<{ root: string; head: string } | null, never, ChildProcessSpawner> =>
	Effect.gen(function* () {
		const r = yield* run("git", ["rev-parse", "--show-toplevel"], { cwd, timeoutMs: 20_000 });
		if (r.code !== 0) return null;
		const root = r.stdout.trim();
		const h = yield* run("git", ["-C", root, "rev-parse", "HEAD"], { timeoutMs: 20_000 });
		return h.code === 0 ? { root, head: h.stdout.trim() } : null;
	});

/** Capture the starting state of a new session's directory. */
export const captureStart = (work: string, sessionId: string, cwd: string): Effect.Effect<SnapMeta | null, FsError, ChildProcessSpawner> =>
	Effect.gen(function* () {
		const done = yield* loadSnap(work, sessionId);
		if (done) return done;
		if (unsuitable(cwd)) return null;
		const d = snapDir(work, sessionId);
		yield* fsTry(() => {
			rmrfSync(d);
			mkdirpSync(d);
		});
		const notes: string[] = [];
		const g = yield* gitInfo(cwd);
		if (g) {
			// Commit + uncommitted changes + untracked files: the exact working tree.
			const diff = yield* run("git", ["-C", g.root, "diff", "--binary", "HEAD"], { timeoutMs: 60_000 });
			const un = yield* run("git", ["-C", g.root, "ls-files", "--others", "--exclude-standard", "-z"], { timeoutMs: 60_000 });
			yield* fsTry(() => {
				writeFileSync(join(d, "uncommitted.patch"), diff.stdout);
				let bytes = 0;
				for (const rel of un.stdout.split("\0").filter(Boolean)) {
					if (HEAVY.test(rel)) continue;
					const abs = join(g.root, rel);
					if (!existsSync(abs) || !statSync(abs).isFile()) continue;
					bytes += statSync(abs).size;
					if (bytes > MAX_BYTES) {
						notes.push("some untracked files were too large to capture");
						break;
					}
					copyIn(abs, join(d, "untracked", rel));
				}
			});
		} else {
			const complete = yield* fsTry(() => {
				let bytes = 0;
				let files = 0;
				let ok = true;
				walk(cwd, (rel, abs) => {
					bytes += statSync(abs).size;
					if (++files > MAX_FILES || bytes > MAX_BYTES) return (ok = false);
					copyIn(abs, join(d, "files", rel));
				});
				if (ok) mkdirpSync(join(d, "files"));
				else rmrfSync(d);
				return ok;
			});
			if (!complete) return null; // too big to copy at every session start; /learn falls back to rebuilding
		}
		const meta: SnapMeta = {
			sessionId,
			cwd,
			started: new Date().toISOString(),
			kind: g ? "git" : "dir",
			...(g ? { root: g.root, head: g.head, sub: relative(g.root, cwd) } : {}),
			notes,
		};
		yield* fsTry(() => {
			writeJsonSync(join(d, "meta.json"), meta);
			writeFileSync(join(d, ".complete"), meta.started);
			prune(work);
		});
		return meta;
	});

function prune(work: string, keep = 40): void {
	const root = join(work, "snapshots");
	if (!existsSync(root)) return;
	const dirs = readdirSync(root)
		.map((n) => ({ n, t: statSync(join(root, n)).mtimeMs }))
		.sort((a, b) => b.t - a.t);
	for (const { n } of dirs.slice(keep)) rmrfSync(join(root, n));
}

export interface EditCall {
	path: string;
	edits: Array<{ oldText: string; newText: string }>;
}

/**
 * Rebuild the starting state of a session that has no captured snapshot:
 * - in a git repo: the last commit before the session started;
 * - otherwise: the files that already existed when it started (creation time), with the
 *   session's own `edit` tool changes reversed. What can't be undone is listed in notes.
 */
export const reconstructStart = (
	work: string,
	rec: Pick<SessionRecord, "id" | "cwd" | "started" | "edits" | "writes">,
): Effect.Effect<SnapMeta, SessionUnreplayable | FsError, ChildProcessSpawner> =>
	Effect.gen(function* () {
		const { cwd, started } = rec;
		const why = unsuitable(cwd);
		if (why) return yield* new SessionUnreplayable({ reason: why });
		if (!(yield* exists(cwd))) return yield* new SessionUnreplayable({ reason: `the session's folder ${cwd} no longer exists` });
		const d = snapDir(work, rec.id);
		yield* fsTry(() => {
			rmrfSync(d);
			mkdirpSync(d);
		});
		const t0 = Date.parse(started);
		const base = { sessionId: rec.id, cwd, started, reconstructed: true };
		const g = yield* gitInfo(cwd);
		if (g) {
			const c = yield* run("git", ["-C", g.root, "rev-list", "-1", `--before=${started}`, "HEAD"], { timeoutMs: 20_000 });
			if (c.code === 0 && c.stdout.trim()) {
				const meta: SnapMeta = {
					...base,
					kind: "git",
					root: g.root,
					head: c.stdout.trim(),
					sub: relative(g.root, cwd),
					notes: ["rebuilt from the last commit before the session; uncommitted changes at that time are not included"],
				};
				yield* fsTry(() => {
					writeFileSync(join(d, "uncommitted.patch"), "");
					writeJsonSync(join(d, "meta.json"), meta);
					writeFileSync(join(d, ".complete"), started);
				});
				return meta;
			}
		}
		const abs = (p: string) => resolve(cwd, p);
		const editsByFile = new Map<string, EditCall[]>();
		for (const e of rec.edits) editsByFile.set(abs(e.path), [...(editsByFile.get(abs(e.path)) ?? []), e]);
		const written = new Set(rec.writes.map(abs));
		const notes: string[] = [];
		yield* fsTry(() => {
			let bytes = 0;
			walk(cwd, (rel, a) => {
				const st = statSync(a);
				const born = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
				if (born >= t0) return; // created during the session
				bytes += st.size;
				if (bytes > MAX_BYTES) {
					notes.push("folder too large; later files were skipped");
					return false;
				}
				const dst = join(d, "files", rel);
				const mine = editsByFile.get(a);
				if (mine) {
					let text = readFileSync(a, "utf8");
					let ok = true;
					for (const call of [...mine].reverse())
						for (const ed of [...call.edits].reverse()) {
							const i = text.indexOf(ed.newText);
							if (i < 0) ok = false;
							else text = text.slice(0, i) + ed.oldText + text.slice(i + ed.newText.length);
						}
					mkdirpSync(dirname(dst));
					writeFileSync(dst, text);
					if (!ok) notes.push(`${rel}: some of the session's edits could not be reversed`);
				} else {
					copyIn(a, dst);
					if (written.has(a)) notes.push(`${rel}: overwritten during the session; its earlier content is unknown`);
					else if (st.mtimeMs >= t0) notes.push(`${rel}: changed during the session by a command; its earlier content is unknown`);
				}
			});
		});
		const meta: SnapMeta = { ...base, kind: "dir", notes };
		yield* fsTry(() => {
			mkdirpSync(join(d, "files"));
			writeJsonSync(join(d, "meta.json"), meta);
			writeFileSync(join(d, ".complete"), started);
		});
		return meta;
	});
