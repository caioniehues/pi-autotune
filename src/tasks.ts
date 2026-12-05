import { cpSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { blocks, Message, parseEvents } from "./events.ts";
import { HEAVY, type EditCall, type SnapMeta, snapDir } from "./snapshot.ts";
import { definedNames, distinctiveNames } from "./surface.ts";
import { readTree, treeDiff } from "./tree.ts";
import { Effect, Option, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { run } from "./proc.ts";
import { decodeJsonLines, readJsonAs, rmrf, sha256 } from "./util.ts";

export interface Score {
	passed: number;
	total: number;
	detail?: string;
}

export interface Task {
	id: string;
	kind: "folder" | "session";
	/** One line for lists and reports. */
	title: string;
	prompt: string;
	/** Create the agent's workspace under `dst`; returns the directory the agent starts in. */
	prepareWorkspace(dst: string): Effect.Effect<string, never, ChildProcessSpawner>;
	/** Read-only copy of the task's inputs for the editors (no grader material). */
	sourceForEditors(dst: string): Effect.Effect<void, never, ChildProcessSpawner>;
	/** What a run changed, as a unified diff. */
	deliverable(workspaceRoot: string): Effect.Effect<string, never, ChildProcessSpawner>;
	/** Strings that must never appear in any model's context (grader paths). */
	hiddenMarkers: string[];
	/** Retrospective grader, only for --verify reports. Never steers anything. Null: no grade. */
	check?: (workspaceRoot: string) => Effect.Effect<Score | null, never, ChildProcessSpawner>;
	/** Distinctive names from this task's inputs, for the generality tripwire. */
	names(touched: readonly string[]): string[];
	/** Content hash of everything the task consists of (frozen held-out sets). */
	fingerprint(): string;
	/** The user's original interactive session as a trajectory, when the task came from one. */
	original?: string;
}

// ---------------------------------------------------------------- task folders

/**
 * A task folder:
 *   task.md       the request
 *   workspace/    the agent's starting files
 *   check         optional; run as `check <workspace>` after a run. It prints a last line
 *                 {"passed": n, "total": m}, or exits 0 for pass / non-zero for fail.
 *   task.json     optional {"check": ["python3", "check.py"]} to run the grader another way
 * Everything outside workspace/ and task.md is hidden from every model.
 */
export function loadFolderTasks(paths: string[]): Task[] {
	const out: Task[] = [];
	for (const p0 of paths) {
		const p = resolve(p0);
		if (!existsSync(p)) throw new Error(`no such task folder: ${p0}`);
		if (existsSync(join(p, "task.md"))) out.push(folderTask(p));
		else
			for (const name of readdirSync(p).sort()) {
				const d = join(p, name);
				if (statSync(d).isDirectory() && existsSync(join(d, "task.md"))) out.push(folderTask(d));
			}
	}
	if (!out.length) throw new Error(`no task folders (with task.md) under: ${paths.join(", ")}`);
	return out;
}

function listFiles(root: string, skip: (rel: string) => boolean = () => false): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const n of readdirSync(d)) {
			const p = join(d, n);
			const rel = relative(root, p).split(sep).join("/");
			if (skip(rel)) continue;
			if (statSync(p).isDirectory()) walk(p);
			else out.push(rel);
		}
	};
	if (existsSync(root)) walk(root);
	return out.sort();
}

/** Optional task.json; an invalid one is ignored, as if it were missing. */
const TaskJson = Schema.Struct({ check: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)) });

function folderTask(dir: string): Task {
	const ws = join(dir, "workspace");
	if (!existsSync(ws)) throw new Error(`${dir}: missing workspace/`);
	const prompt = readFileSync(join(dir, "task.md"), "utf8");
	const meta = readJsonAs(TaskJson, join(dir, "task.json"), {});
	const checkCmd = meta.check ?? (existsSync(join(dir, "check")) ? [join(dir, "check")] : undefined);
	const hidden = listFiles(dir, (rel) => rel === "workspace" || rel.startsWith("workspace/") || rel === "task.md");
	const isNoise = (rel: string) => /(^|\/)(__pycache__|\.pytest_cache|node_modules)(\/|$)|\.pyc$/.test(rel);
	const markers = new Set<string>([dir]);
	for (const rel of hidden) {
		if (isNoise(rel)) continue;
		if (rel.includes("/")) markers.add(rel);
		if (basename(rel).includes(".")) markers.add(basename(rel));
	}
	// A hidden file that shares its name with a workspace file is not a usable marker.
	const wsNames = new Set(listFiles(ws).map((r) => basename(r)));
	for (const m of [...markers]) if (wsNames.has(m)) markers.delete(m);
	return {
		id: basename(dir),
		kind: "folder",
		title: `${basename(dir)}: ${prompt.split("\n").find((l) => l.trim())?.slice(0, 80) ?? ""}`,
		prompt: `${prompt.trim()}\n\nWork in the current directory.`,
		hiddenMarkers: [...markers],
		prepareWorkspace: (dst) =>
			Effect.sync(() => {
				rmrf(dst);
				cpSync(ws, dst, { recursive: true });
				return dst;
			}),
		sourceForEditors: (dst) => Effect.sync(() => cpSync(ws, dst, { recursive: true, filter: (s) => !isNoise(relative(ws, s)) })),
		deliverable: (root) =>
			Effect.sync(() => {
				const strip = (t: Record<string, string>) => Object.fromEntries(Object.entries(t).filter(([k]) => !isNoise(k)));
				return treeDiff(strip(readTree(ws)), strip(readTree(root))) || "(no changes)";
			}),
		check: checkCmd
			? (root) =>
					Effect.gen(function* () {
						const [c, ...a] = checkCmd;
						const r = yield* run(c, [...a, root], { cwd: dir, timeoutMs: 300_000 });
						const last = r.stdout.trim().split("\n").pop() ?? "";
						try {
							const j = JSON.parse(last) as { passed?: number; total?: number };
							if (typeof j.passed === "number" && typeof j.total === "number" && j.total > 0)
								return { passed: j.passed, total: j.total, detail: r.stdout.slice(-2000) };
						} catch {
							/* exit-code grader */
						}
						if (r.code === null) return null;
						return { passed: r.code === 0 ? 1 : 0, total: 1, detail: (r.stdout + r.stderr).slice(-2000) };
					})
			: undefined,
		names() {
			const files = listFiles(ws, isNoise);
			const names = files.map((f) => basename(f));
			for (const f of files) {
				if (/\.(py|ts|js|mjs|go|rs|java|rb|kt|swift|c|h|cpp|cs)$/.test(f))
					names.push(...definedNames(readFileSync(join(ws, f), "utf8")));
			}
			return [...distinctiveNames(names)];
		},
		fingerprint() {
			const files = listFiles(dir, isNoise);
			return sha256(files.map((f) => `${f}\0${sha256(readFileSync(join(dir, f)))}`).join("\n"));
		},
	};
}

// ---------------------------------------------------------------- the current session

export interface SessionRecord {
	id: string;
	file: string;
	cwd: string;
	started: string;
	/** The user's requests on the active branch. */
	prompts: string[];
	/** provider/model that produced most of the assistant turns on the active branch */
	model: string | null;
	/** Edits and writes on every branch, in file order: leaving a branch with /tree does not undo them. */
	edits: EditCall[];
	writes: string[];
	/** The active branch's transcript. */
	trajectory: string;
}

/** One line of a pi session file. Lines that do not decode are skipped. */
const Entry = Schema.Struct({
	type: Schema.optionalKey(Schema.String),
	id: Schema.optionalKey(Schema.String),
	parentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
	cwd: Schema.optionalKey(Schema.String),
	timestamp: Schema.optionalKey(Schema.String),
	message: Schema.optionalKey(Message),
});

const EditItem = Schema.Struct({ oldText: Schema.String, newText: Schema.String });
/** `edit` tool arguments: a list of edits, or one oldText/newText pair. Invalid items are skipped. */
const EditArgs = Schema.Struct({
	path: Schema.String,
	edits: Schema.optionalKey(Schema.Array(Schema.Unknown)),
	oldText: Schema.optionalKey(Schema.String),
	newText: Schema.optionalKey(Schema.String),
});
const WriteArgs = Schema.Struct({ path: Schema.String });
const decodeEditItem = Schema.decodeUnknownOption(EditItem);
const decodeEditArgs = Schema.decodeUnknownOption(EditArgs);
const decodeWriteArgs = Schema.decodeUnknownOption(WriteArgs);

/**
 * The entries of the active branch, as pi loads a session: from the last entry back to the
 * root along `parentId`. Entries without ids (an older format) are all one branch.
 */
function activeBranch<E extends { type?: string; id?: string; parentId?: string | null }>(entries: readonly E[]): Set<E> {
	const tree = entries.filter((e) => e.type !== "session");
	const leaf = tree.at(-1);
	if (!leaf?.id) return new Set(tree);
	const byId = new Map(tree.filter((e) => e.id).map((e) => [e.id, e]));
	const path = new Set<E>();
	for (let e: E | undefined = leaf; e && !path.has(e); e = e.parentId ? byId.get(e.parentId) : undefined) path.add(e);
	return path;
}

/** Read a pi session file: the user's requests, the model used, the edits made, the transcript. */
export function readSession(file: string): SessionRecord {
	const entries = decodeJsonLines(Entry, readFileSync(file, "utf8"));
	const head = entries.find((e) => e.type === "session") ?? {};
	const active = activeBranch(entries);
	const prompts: string[] = [];
	const models = new Map<string, number>();
	const edits: EditCall[] = [];
	const writes: string[] = [];
	const asEvents: string[] = [];
	for (const e of entries) {
		if (e.type !== "message" || !e.message) continue;
		const m = e.message;
		const onBranch = active.has(e);
		if (onBranch) asEvents.push(JSON.stringify({ type: "message_end", message: m }));
		if (m.role === "user" && onBranch) {
			const text = blocks(m)
				.filter((b) => b.type === "text")
				.map((b) => b.text ?? "")
				.join("")
				.trim();
			if (text && !text.startsWith("/")) prompts.push(text);
		} else if (m.role === "assistant") {
			if (onBranch && m.provider && m.model) models.set(`${m.provider}/${m.model}`, (models.get(`${m.provider}/${m.model}`) ?? 0) + 1);
			for (const b of blocks(m)) {
				if (b.type !== "toolCall") continue;
				if (b.name === "edit") {
					const a = decodeEditArgs(b.arguments);
					if (Option.isNone(a)) continue;
					const { path, edits: list, oldText, newText } = a.value;
					const items = list ? list.flatMap((x) => Option.toArray(decodeEditItem(x))) : oldText !== undefined ? [{ oldText, newText: newText ?? "" }] : [];
					edits.push({ path, edits: items });
				} else if (b.name === "write") {
					const a = decodeWriteArgs(b.arguments);
					if (Option.isSome(a)) writes.push(a.value.path);
				}
			}
		}
	}
	let model: string | null = null;
	let best = 0;
	for (const [k, n] of models) if (n >= best) [model, best] = [k, n]; // ties go to the later one
	return {
		id: String(head.id ?? basename(file)),
		file,
		cwd: String(head.cwd ?? ""),
		started: String(head.timestamp ?? ""),
		prompts,
		model,
		edits,
		writes,
		trajectory: parseEvents(asEvents.join("\n")).trajectory,
	};
}

/** The request replayed from a session: the first message, then the user's follow-ups in order. */
export function sessionPrompt(prompts: string[]): string {
	if (prompts.length <= 1) return prompts[0] ?? "";
	return `${prompts[0]}\n\nLater in the same conversation the user also said, in order:\n${prompts
		.slice(1)
		.map((p, i) => `${i + 1}. ${p}`)
		.join("\n")}\n\nDo all of it.`;
}

const HEAVY_SPECS = ["**/.git/**", "**/node_modules/**", "**/.venv/**", "**/venv/**", "**/__pycache__/**", "**/.cache/**", "**/dist/**", "**/build/**", "**/target/**"].map((g) => `:(exclude,glob)${g}`);

function textTree(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (!existsSync(dir)) return out;
	for (const rel of listFiles(dir, (r) => HEAVY.test(r))) {
		const p = join(dir, rel);
		const st = statSync(p);
		if (st.size > 1_000_000) {
			out[rel] = `(large file, ${st.size} bytes)\n`;
			continue;
		}
		const buf = readFileSync(p);
		out[rel] = buf.includes(0) ? `(binary file, ${st.size} bytes, sha ${sha256(buf).slice(0, 12)})\n` : buf.toString("utf8");
	}
	return out;
}

export function learnTask(rec: SessionRecord, snap: SnapMeta, work: string): Task {
	const sd = snapDir(work, snap.sessionId);
	const name = basename(snap.cwd).replace(/[^A-Za-z0-9_.-]/g, "_") || "session";
	// A failed git command is a defect: the snapshot was checked when it was taken.
	const git = (args: string[]) =>
		Effect.flatMap(run("git", args, { timeoutMs: 120_000 }), (r) =>
			r.code === 0 ? Effect.succeed(r) : Effect.die(new Error(`git ${args.join(" ")}: ${r.stderr.trim()}`)),
		);
	const prepare = (dst: string): Effect.Effect<string, never, ChildProcessSpawner> =>
		Effect.gen(function* () {
			rmrf(dst);
			if (snap.kind === "git") {
				// A clone, never a worktree: nothing is written into the user's repository, and the
				// remote is removed so a replayed request cannot push anywhere.
				yield* git(["clone", "--quiet", "--shared", "--no-checkout", snap.root!, dst]);
				yield* git(["-C", dst, "checkout", "--quiet", "--detach", snap.head!]);
				yield* git(["-C", dst, "remote", "remove", "origin"]);
				const patch = join(sd, "uncommitted.patch");
				if (existsSync(patch) && statSync(patch).size) yield* git(["-C", dst, "apply", "--binary", "--whitespace=nowarn", patch]);
				if (existsSync(join(sd, "untracked"))) cpSync(join(sd, "untracked"), dst, { recursive: true });
				return snap.sub ? join(dst, snap.sub) : dst;
			}
			cpSync(join(sd, "files"), dst, { recursive: true });
			return dst;
		});
	return {
		id: `${name}-${rec.id.slice(-8)}`,
		kind: "session",
		title: `${snap.cwd}: ${rec.prompts[0]?.replace(/\s+/g, " ").slice(0, 80) ?? ""}`,
		prompt: sessionPrompt(rec.prompts),
		hiddenMarkers: [],
		original: rec.trajectory,
		prepareWorkspace: prepare,
		sourceForEditors: (dst) => Effect.andThen(prepare(dst), Effect.sync(() => rmrf(join(dst, ".git")))),
		deliverable: (root) =>
			Effect.gen(function* () {
				if (snap.kind === "git") {
					yield* run("git", ["-C", root, "add", "-A", "-N", "."], { timeoutMs: 60_000 });
					const d = yield* run("git", ["-C", root, "diff", "--no-color", "--no-ext-diff", "--", ".", ...HEAVY_SPECS], { timeoutMs: 60_000 });
					return d.stdout.trim() ? d.stdout : "(no changes)";
				}
				return treeDiff(textTree(join(sd, "files")), textTree(root)) || "(no changes)";
			}),
		names(touched) {
			const names: string[] = [];
			const base = snap.kind === "git" ? null : join(sd, "files");
			for (const rel of touched) {
				names.push(basename(rel));
				const p = base ? join(base, rel) : join(snap.root!, rel);
				if (!rel.startsWith("..") && existsSync(p) && statSync(p).isFile() && statSync(p).size < 1_000_000)
					names.push(...definedNames(readFileSync(p, "utf8")));
			}
			return [...distinctiveNames(names)];
		},
		fingerprint() {
			return sha256(`${snap.sessionId}\0${rec.prompts.join("\0")}`);
		},
	};
}
