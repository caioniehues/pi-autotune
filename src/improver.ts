import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema, type Semaphore } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { makeEditorAgent } from "./agentdir.ts";
import { markerPattern } from "./events.ts";
import { runPi } from "./pi.ts";
import { readTree, type Tree, writeTree } from "./tree.ts";
import { type FsError, fsTry, mkdirp, readJsonAs, rmrf, writeJson, writeText } from "./util.ts";

/*
 * An improver session: one pi session on the improver model, in a throwaway workspace that
 * holds only what the session may read (`context/`). Editors edit the overlay in place at
 * `context/harness/`; the reflector writes files the caller names in `outputs`. Every
 * context is checked for grader material before the session starts.
 */

/** Grader material reached a model's context; the session is refused. */
export class LeakDetected extends Schema.TaggedError<LeakDetected>()("LeakDetected", { hits: Schema.Array(Schema.String), path: Schema.String }) {
	override get message() {
		return `LEAK: grader material ${JSON.stringify(this.hits)} in model context: ${this.path}`;
	}
}

export interface Spec {
	/** Job-relative folder for this session's transcript and cached result. */
	record: string;
	/** Names this session's requests in the limiter's statistics. */
	runId: string;
	/** Short name for progress lines. */
	label: string;
	prompt: string;
	/** Files the session reads, relative to `context/`. */
	context: Tree;
	/** Writes the task's input files into `context/source/`. */
	source?: (dst: string) => Effect.Effect<void, FsError, ChildProcessSpawner>;
	/** The overlay to edit in place at `context/harness/`; the session's result `tree`. */
	harness?: Tree;
	/** Strings that must not appear anywhere in the workspace. */
	markers: string[];
	/** Problems with the edited overlay. The session gets them back once to fix them; if they remain, the starting overlay is kept. */
	check?: (tree: Tree, notes: string) => Effect.Effect<string[], FsError, ChildProcessSpawner>;
	/** Workspace-relative files to read back after the session (missing files are left out). */
	outputs?: string[];
}

export const Outcome = Schema.Struct({
	/** The overlay at `context/harness/` after the session (the starting one if it fell back). */
	tree: Schema.Record(Schema.String, Schema.String),
	/** The `<notes>` of the final reply, or the whole reply. */
	notes: Schema.String,
	outputs: Schema.Record(Schema.String, Schema.String),
	cost: Schema.Number,
	/** The check's findings per attempt. */
	validator: Schema.Array(Schema.Array(Schema.String)),
	fellBack: Schema.Boolean,
});
export interface Outcome extends Schema.Schema.Type<typeof Outcome> {}

export interface Deps {
	jobDir: string;
	/** The user's real pi config: models.json and auth.json come from here. */
	agentDir: string;
	model: string;
	timeoutSec: number;
	piCommand?: readonly string[];
	/** Point the session's models.json at the limiter. */
	route: (runId: string) => (dir: string) => Effect.Effect<void, FsError>;
	/** Limits the improver's pi processes. */
	slot: Semaphore.Semaphore;
	log: (line: string) => void;
	/** Called once per session that actually ran (not for cached results). */
	ran: (spec: Spec, outcome: Outcome) => Effect.Effect<void, FsError>;
}

const FLAGS = ["-na", "-nc", "--no-mcp", "-ne", "-ns", "-np"];

const notesOf = (text: string) => (/<notes>([\s\S]*?)<\/notes>/.exec(text)?.[1] ?? text).trim();

/** Bytes of a file read and searched at once. */
export const LEAK_WINDOW = 16 * 2 ** 20;

/**
 * The markers a file mentions, by the rules of `leakHits`, for a file of any size. The file is
 * read in windows as latin1 (one character per byte), with the markers encoded the same way.
 * Each window also reads the byte before it and enough bytes after it for the boundary checks,
 * and counts only the matches that start inside it.
 */
function fileHits(path: string, markers: string[]): string[] {
	const keys = markers.map((m) => Buffer.from(m).toString("latin1"));
	const patterns = keys.map((k) => markerPattern(k, "g"));
	const reach = Math.max(...keys.map((k) => k.length)) + 1;
	const size = statSync(path).size;
	const found = new Set<number>();
	const buf = Buffer.alloc(1 + LEAK_WINDOW + reach);
	const fd = openSync(path, "r");
	try {
		for (let start = 0; start < size; start += LEAK_WINDOW) {
			const from = Math.max(0, start - 1);
			const text = buf.toString("latin1", 0, readSync(fd, buf, 0, start - from + LEAK_WINDOW + reach, from));
			patterns.forEach((re, i) => {
				for (const m of text.matchAll(re))
					if (from + m.index >= start && from + m.index < start + LEAK_WINDOW) {
						found.add(i);
						break;
					}
			});
		}
	} finally {
		closeSync(fd);
	}
	return markers.filter((_, i) => found.has(i));
}

/** The first file under `root` that mentions a marker. */
function findLeak(root: string, markers: string[]): LeakDetected | null {
	if (!markers.length) return null;
	for (const n of readdirSync(root)) {
		const p = join(root, n);
		if (statSync(p).isDirectory()) {
			const found = findLeak(p, markers);
			if (found) return found;
		} else {
			const hits = fileHits(p, markers);
			if (hits.length) return new LeakDetected({ hits, path: p });
		}
	}
	return null;
}

/** Run improver sessions for one job. A session whose result is cached is not run again. */
export function make(d: Deps) {
	const run = (spec: Spec): Effect.Effect<Outcome, LeakDetected | FsError, ChildProcessSpawner> => {
		const resPath = join(d.jobDir, spec.record, "result.json");
		return Effect.flatMap(readJsonAs(Schema.NullOr(Outcome), resPath, null), (cached) => (cached ? Effect.succeed(cached) : session(spec, resPath)));
	};
	const session = (spec: Spec, resPath: string): Effect.Effect<Outcome, LeakDetected | FsError, ChildProcessSpawner> => {
		const od = join(d.jobDir, spec.record);
		const wd = join(d.jobDir, "scratch", spec.record);
		const ws = join(wd, "ws");
		const ctx = join(ws, "context");
		const start = spec.harness ?? {};
		return Effect.gen(function* () {
			yield* rmrf(wd);
			yield* writeTree(spec.context, ctx);
			if (spec.source) yield* spec.source(join(ctx, "source"));
			if (spec.harness) {
				yield* mkdirp(join(ctx, "harness"));
				yield* writeTree(start, join(ctx, "harness"));
			}
			const leak = yield* fsTry(() => findLeak(ws, spec.markers));
			if (leak) return yield* leak;
			yield* makeEditorAgent(join(wd, "agent"), d.agentDir, d.model, d.route(spec.runId));
			yield* mkdirp(od);
			const go = (prompt: string, n: number) =>
				runPi({
					agentDir: join(wd, "agent"),
					cwd: ws,
					prompt,
					model: d.model,
					eventsPath: join(od, `events${n}.jsonl`),
					timeoutSec: d.timeoutSec,
					flags: FLAGS,
					command: d.piCommand,
				});
			d.log(`${spec.label}: working`);
			let r = yield* go(spec.prompt, 1);
			let cost = r.cost;
			let notes = notesOf(r.final);
			let transcript = r.trajectory;
			let tree = yield* readTree(join(ctx, "harness"));
			const attempts: string[][] = [];
			let fellBack = false;
			if (spec.check) {
				let errs = yield* spec.check(tree, notes);
				attempts.push(errs);
				if (errs.length) {
					d.log(`${spec.label}: validator rejected ${errs.length} issue(s); one retry`);
					const fix = `${spec.prompt}\n\n## Your previous edit was REJECTED by the validator\n${errs.map((e) => `- ${e}`).join("\n")}\nYour edits are still in context/harness/. Fix them and reply again with <notes>.`;
					r = yield* go(fix, 2);
					cost += r.cost;
					notes = notesOf(r.final);
					transcript += `\n\n[RETRY]\n${r.trajectory}`;
					tree = yield* readTree(join(ctx, "harness"));
					errs = yield* spec.check(tree, notes);
					attempts.push(errs);
				}
				if (errs.length) {
					d.log(`${spec.label}: rejected twice; keeping its starting harness`);
					tree = start;
					notes = `FALLBACK (validator: ${errs.join("; ")})\n\n${notes}`;
					fellBack = true;
				}
			}
			const outputs: Record<string, string> = {};
			yield* fsTry(() => {
				for (const rel of spec.outputs ?? []) if (existsSync(join(ws, rel))) outputs[rel] = readFileSync(join(ws, rel), "utf8");
			});
			const outcome: Outcome = { tree: spec.harness ? tree : {}, notes, outputs, cost, validator: attempts, fellBack };
			yield* writeText(join(od, "trajectory.md"), transcript);
			yield* writeJson(resPath, outcome);
			yield* d.ran(spec, outcome);
			d.log(`${spec.label}: done ($${cost.toFixed(4)})`);
			return outcome;
		}).pipe(
			Effect.ensuring(Effect.orDie(rmrf(wd))),
			d.slot.withPermit,
		);
	};
	return { run };
}
