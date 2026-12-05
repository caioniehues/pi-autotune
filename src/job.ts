import { join } from "node:path";
import { Cause, Effect, Exit } from "effect";
import { configHash, type Route } from "./agentdir.ts";
import { type Config, loadInstalled, type Paths } from "./config.ts";
import { Job, maxTaskRuns, type Stage, type TaskSummary } from "./engine.ts";
import { Library } from "./library.ts";
import * as Limiter from "./proxy.ts";
import type { Task } from "./tasks.ts";
import { type Tree, treeDiff, treesEqual } from "./tree.ts";
import { type FsError, rmrf, writeText } from "./util.ts";
import { type AblationResult, ablateLibrary, ablationTable, type VerifyResult, verify, verifyTable } from "./verify.ts";

/*
 * One job: one /learn, from the tasks to the report and the proposed overlay. Each task goes
 * through the engine, the library is consolidated into one overlay, and, with held-out
 * tasks, the overlay and the library are measured. Nothing here changes the user's pi:
 * the caller asks and installs.
 */

export interface JobSpec {
	jobId: string;
	paths: Paths;
	config: Config;
	worker: string;
	improver: string;
	routes: Route[];
	tasks: Task[];
	/** Held-out task folders with a check; empty skips the measurements. */
	verifyTasks: Task[];
	/** Runs per arm in the measurements. */
	runs: number;
	/** Fingerprints of the held-out tasks when the job started. */
	frozen: Record<string, string>;
}

export interface JobHooks {
	log: (line: string) => void;
	stage: (stage: Stage, detail: string) => void;
	/** Task `no` (1-based) of the job starts. */
	task: (no: number, task: Task) => void;
}

export interface JobResult {
	report: string;
	reportPath: string;
	/** The overlay installed before the job (what the proposal replaces). */
	owned: Tree;
	proposed: Tree;
}

/**
 * The most worker runs a job can make. Learning: `maxTaskRuns(true)` per task. Verifying, per
 * held-out task: current vs proposed (2 × runs), and the library test, which runs whenever the
 * library has entries by then (a training task can add the first one): two improvement passes
 * that share one reference run, then 2 × runs.
 */
export function maxWorkerRuns(tasks: number, verifyTasks: number, runs: number): { learn: number; total: number } {
	const learn = tasks * maxTaskRuns(true).total;
	const libraryTest = 2 * maxTaskRuns(false).total - 1 + runs * 2;
	return { learn, total: learn + verifyTasks * (runs * 2 + libraryTest) };
}

/** Run one job. Interrupting it kills its runs; its scratch folders are removed either way. */
export const runJob = (o: JobSpec, hooks: JobHooks) =>
	Effect.gen(function* () {
		const owned: Tree = (yield* loadInstalled(o.paths))?.overlay ?? {};
		const limiter = yield* Limiter.make((prov) => o.config.concurrency[prov] ?? 1);
		const job = new Job(o.jobId, { ...o, limiter, owned, log: hooks.log, stage: hooks.stage });
		yield* Effect.addFinalizer((exit) =>
			Effect.orDie(
				Effect.andThen(
					rmrf(join(job.dir, "scratch")),
					Exit.isFailure(exit) ? job.ledger({ stage: "job-error", error: Cause.pretty(exit.cause) }) : Effect.void,
				),
			),
		);
		const before = yield* configHash(o.paths.agentDir);
		yield* job.init();
		const summaries: TaskSummary[] = [];
		for (const [i, t] of o.tasks.entries()) {
			hooks.task(i + 1, t);
			const ex = yield* Effect.exit(job.trainTask(t));
			if (Exit.isSuccess(ex)) summaries.push(ex.value);
			else {
				yield* job.ledger({ stage: "task-error", task: t.id, error: Cause.pretty(ex.cause) });
				summaries.push({
					task: t.id,
					title: t.title,
					adoptedChanged: false,
					adopted: owned,
					notes: {},
					library: false,
					provenance: {},
					used: [],
					revised: [],
					retired: [],
					skipped: errorMessage(Cause.squash(ex.cause)),
				});
			}
		}
		const cons = yield* job.consolidate();
		const proposed = cons.tree;
		let ver: VerifyResult | undefined;
		if (o.verifyTasks.length && !treesEqual(proposed, owned)) {
			ver = yield* verify(job, o.verifyTasks, o.runs, owned, proposed, o.frozen, (d, n) => hooks.stage("verify", `held-out check, run ${d}/${n}`));
		}
		let abl: AblationResult | undefined;
		if (o.verifyTasks.length && (yield* job.lib.entries()).length) {
			abl = yield* ablateLibrary(job, o.verifyTasks, o.runs, job.lib, o.frozen, (detail) => hooks.stage("verify", detail));
		}
		const report = buildReport({
			spec: o,
			job,
			summaries,
			owned,
			proposed,
			notes: cons.notes,
			ver,
			abl,
			library: yield* libraryNow(job.lib),
			changed: yield* job.configChanges(before),
		});
		const reportPath = join(o.paths.state, "reports", `${o.jobId}.md`);
		yield* writeText(reportPath, report);
		return { report, reportPath, owned, proposed } satisfies JobResult;
	}).pipe(Effect.scoped);

export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The library after the job: its active entries, and how many a later task reused. */
interface LibraryNow {
	entries: number;
	reusedEver: number;
}

const libraryNow = (lib: Library): Effect.Effect<LibraryNow, FsError> =>
	Effect.gen(function* () {
		const entries = yield* lib.entries();
		let reusedEver = 0;
		for (const e of entries) if ((yield* lib.stats(e)).uses.length) reusedEver++;
		return { entries: entries.length, reusedEver };
	});

/** Harnessing-level recursion, made visible: what the library contributed and how it changed. */
function learningLines(summaries: TaskSummary[], lib: LibraryNow): string[] {
	const lines: string[] = [];
	for (const s of summaries) {
		if (s.skipped) continue;
		const used = s.used.length
			? s.used
					.map(
						(u) =>
							`\`${u.entry}\` (${u.cited ? "cited" : "not cited"}, ${Math.round(u.containment * 100)}% of a candidate taken from it, ${u.kept ? "survived the probes" : "did not survive"})`,
					)
					.join("; ")
			: "none";
		lines.push(`- **${s.task}**: reused from the library: ${used}.`);
		if (s.revised.length) lines.push(`  Revised with this task's evidence: ${s.revised.map((e) => `\`${e}\``).join(", ")}.`);
		if (s.retired.length) lines.push(`  Retired (contradicted or superseded): ${s.retired.map((e) => `\`${e}\``).join(", ")}.`);
		lines.push(`  ${s.library ? "Added its own entry to the library." : "Added no entry (no lesson the runs support)."}`);
	}
	lines.push("", `Library now: ${lib.entries} active entr${lib.entries === 1 ? "y" : "ies"}, ${lib.reusedEver} of them reused by a later task at least once.`);
	return lines;
}

/** The files that differ between two trees, by path, with what happened to each. */
function changes(a: Tree, b: Tree): Array<{ rel: string; kind: "add" | "change" | "remove" }> {
	return [...new Set([...Object.keys(a), ...Object.keys(b)])]
		.sort()
		.filter((rel) => a[rel] !== b[rel])
		.map((rel) => ({ rel, kind: a[rel] === undefined ? "add" : b[rel] === undefined ? "remove" : "change" }));
}

/** "3 files: 1 changed, 2 added". */
export function countChanges(a: Tree, b: Tree): string {
	const all = changes(a, b);
	const n = (kind: string) => all.filter((c) => c.kind === kind).length;
	const parts = [n("change") && `${n("change")} changed`, n("add") && `${n("add")} added`, n("remove") && `${n("remove")} removed`].filter(Boolean);
	return `${all.length} file${all.length === 1 ? "" : "s"}: ${parts.join(", ")}`;
}

function summarize(a: Tree, b: Tree): string {
	const label = { add: "+ add   ", remove: "- remove", change: "~ change" };
	return changes(a, b)
		.map((c) => `${label[c.kind]} ${c.rel}`)
		.join("\n");
}

/** Everything the report shows. */
interface ReportInput {
	spec: JobSpec;
	job: Job;
	summaries: TaskSummary[];
	owned: Tree;
	proposed: Tree;
	/** The consolidator's notes. */
	notes: string;
	ver: VerifyResult | undefined;
	abl: AblationResult | undefined;
	library: LibraryNow;
	/** Files in the real config that changed during the job. */
	changed: string[];
}

function buildReport({ spec: o, job, summaries, owned, proposed, notes, ver, abl, library, changed }: ReportInput): string {
	const out = [
		`# /learn report (${o.jobId})`,
		"",
		`Worker (improved): \`${o.worker}\` · Improver: \`${o.improver}\` · Tasks: ${o.tasks.length}`,
		"",
		"## What happened per task",
		"",
		...summaries.map(
			(s) =>
				`- **${s.task}**: ${s.skipped ? `skipped (${s.skipped})` : `${s.adoptedChanged ? "harness changed" : "kept the harness"}; ${s.library ? "lesson saved to the library" : "no supported lesson"}`}  \n  ${s.title}`,
		),
		"",
		"## How the improvement process learned",
		"",
		...learningLines(summaries, library),
		"",
		"## Proposed change to your pi",
		"",
		treesEqual(owned, proposed) ? "_None._" : `\`\`\`\n${summarize(owned, proposed)}\n\`\`\`\n\n\`\`\`diff\n${treeDiff(owned, proposed)}\`\`\``,
		"",
		"## Why (consolidator notes)",
		"",
		notes || "_none_",
		"",
	];
	if (ver) {
		out.push(
			`## Held-out check (${o.runs} runs per arm, tasks the improver never saw)`,
			"",
			verifyTable(ver),
			"",
			"Small samples: read effects as direction. An ungraded run is missing, not a zero.",
			"",
		);
	} else if (o.verifyTasks.length) out.push("## Held-out check", "", "_Skipped: nothing to compare._", "");
	if (abl) {
		out.push(
			"## Does the library improve the improvement? (held-out ablation)",
			"",
			"Each held-out task was improved twice from the same reference run: with the library, and with an empty one. Each resulting harness was then run on that task.",
			"",
			ablationTable(abl),
			"",
		);
	}
	out.push(
		"## Cost and safety",
		"",
		`- Improver cost: $${job.improverCost.toFixed(4)}; worker cost: $${job.workerCost.toFixed(4)} (local models report $0).`,
		`- Your real pi config during the job: ${changed.length ? `changed outside this tool: ${changed.join(", ")} (e.g. by your own pi session)` : "unchanged"}.`,
		`- Records: \`${job.dir}\``,
	);
	return `${out.join("\n")}\n`;
}
