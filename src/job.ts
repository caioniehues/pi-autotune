import { join } from "node:path";
import { Cause, Effect, Exit } from "effect";
import { configHash, type Route } from "./agentdir.ts";
import { type Config, loadInstalled, type Paths } from "./config.ts";
import { Job, type Stage, type TaskSummary } from "./engine.ts";
import { Library } from "./library.ts";
import * as Limiter from "./proxy.ts";
import type { Task } from "./tasks.ts";
import { type Tree, treeDiff, treesEqual } from "./tree.ts";
import { rmrf, writeText } from "./util.ts";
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
 * The most worker runs a job can make. Learning: per task 1 replay + up to 2 candidates + 1
 * check. Verifying: current vs proposed (2 × runs per task), plus, once the library has
 * entries, the library test (two improvement passes of up to 6 runs, sharing one replay,
 * then 2 × runs).
 */
export function maxWorkerRuns(p: Paths, tasks: number, verifyTasks: number, runs: number): { learn: number; total: number } {
	const libEntries = new Library(join(p.state, "library")).entries().length;
	const learn = tasks * 4;
	return { learn, total: learn + verifyTasks * (runs * 2 + (libEntries ? 7 + runs * 2 : 0)) };
}

/** Run one job. Interrupting it kills its runs; its scratch folders are removed either way. */
export const runJob = (o: JobSpec, hooks: JobHooks) =>
	Effect.gen(function* () {
		const owned: Tree = loadInstalled(o.paths)?.overlay ?? {};
		const limiter = yield* Limiter.make((prov) => o.config.concurrency[prov] ?? 1);
		const job = new Job(o.jobId, {
			paths: o.paths,
			config: o.config,
			worker: o.worker,
			improver: o.improver,
			limiter,
			routes: o.routes,
			owned,
			log: hooks.log,
			stage: hooks.stage,
		});
		yield* Effect.addFinalizer((exit) =>
			Effect.sync(() => {
				rmrf(join(job.dir, "scratch"));
				if (Exit.isFailure(exit)) job.ledger({ stage: "job-error", error: Cause.pretty(exit.cause) });
			}),
		);
		const before = configHash(o.paths.agentDir);
		yield* job.init();
		const summaries: TaskSummary[] = [];
		for (const [i, t] of o.tasks.entries()) {
			hooks.task(i + 1, t);
			const ex = yield* Effect.exit(job.trainTask(t));
			if (Exit.isSuccess(ex)) summaries.push(ex.value);
			else {
				job.ledger({ stage: "task-error", task: t.id, error: Cause.pretty(ex.cause) });
				summaries.push({ task: t.id, title: t.title, adoptedChanged: false, adopted: owned, notes: {}, library: false, provenance: {}, used: [], revised: [], retired: [], skipped: errorMessage(Cause.squash(ex.cause)) });
			}
		}
		const cons = yield* job.consolidate();
		const proposed = cons.tree;
		let ver: VerifyResult | undefined;
		if (o.verifyTasks.length && !treesEqual(proposed, owned)) {
			ver = yield* verify(job, o.verifyTasks, o.runs, owned, proposed, o.frozen, (d, n) => hooks.stage("verify", `held-out check, run ${d}/${n}`));
		}
		let abl: AblationResult | undefined;
		if (o.verifyTasks.length && job.lib.entries().length) {
			abl = yield* ablateLibrary(job, o.verifyTasks, o.runs, job.lib, o.frozen, (detail) => hooks.stage("verify", detail));
		}
		const report = buildReport(o, job, summaries, owned, proposed, cons.notes, ver, abl, job.configChanges(before));
		const reportPath = join(o.paths.state, "reports", `${o.jobId}.md`);
		writeText(reportPath, report);
		return { report, reportPath, owned, proposed } satisfies JobResult;
	}).pipe(Effect.scoped);

export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Harnessing-level recursion, made visible: what the library contributed and how it changed. */
function learningLines(job: Job, summaries: TaskSummary[]): string[] {
	const lines: string[] = [];
	for (const s of summaries) {
		if (s.skipped) continue;
		const used = s.used.length
			? s.used
					.map((u) => `\`${u.entry}\` (${u.cited ? "cited" : "not cited"}, ${Math.round(u.containment * 100)}% of a candidate taken from it, ${u.kept ? "survived the probes" : "did not survive"})`)
					.join("; ")
			: "none";
		lines.push(`- **${s.task}**: reused from the library: ${used}.`);
		if (s.revised.length) lines.push(`  Revised with this task's evidence: ${s.revised.map((e) => `\`${e}\``).join(", ")}.`);
		if (s.retired.length) lines.push(`  Retired (contradicted or superseded): ${s.retired.map((e) => `\`${e}\``).join(", ")}.`);
		lines.push(`  ${s.library ? "Added its own entry to the library." : "Added no entry (no lesson the runs support)."}`);
	}
	const entries = job.lib.entries();
	const reusedEver = entries.filter((e) => job.lib.stats(e).uses.length).length;
	lines.push("", `Library now: ${entries.length} active entr${entries.length === 1 ? "y" : "ies"}, ${reusedEver} of them reused by a later task at least once.`);
	return lines;
}

/** "3 files: 1 changed, 2 added". */
export function countChanges(a: Tree, b: Tree): string {
	let add = 0;
	let change = 0;
	let remove = 0;
	for (const rel of new Set([...Object.keys(a), ...Object.keys(b)])) {
		if (a[rel] === b[rel]) continue;
		if (a[rel] === undefined) add++;
		else if (b[rel] === undefined) remove++;
		else change++;
	}
	const parts = [change && `${change} changed`, add && `${add} added`, remove && `${remove} removed`].filter(Boolean);
	return `${add + change + remove} file${add + change + remove === 1 ? "" : "s"}: ${parts.join(", ")}`;
}

function summarize(a: Tree, b: Tree): string {
	const lines: string[] = [];
	for (const rel of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
		if (a[rel] === b[rel]) continue;
		lines.push(`${a[rel] === undefined ? "+ add   " : b[rel] === undefined ? "- remove" : "~ change"} ${rel}`);
	}
	return lines.join("\n");
}

function buildReport(
	o: JobSpec,
	job: Job,
	summaries: TaskSummary[],
	owned: Tree,
	proposed: Tree,
	notes: string,
	ver: VerifyResult | undefined,
	abl: AblationResult | undefined,
	changed: string[],
): string {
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
		...learningLines(job, summaries),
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
		`- Improver cost: $${job.editorCost.toFixed(4)}; worker cost: $${job.workerCost.toFixed(4)} (local models report $0).`,
		`- Your real pi config during the job: ${changed.length ? `changed outside this tool: ${changed.join(", ")} (e.g. by your own pi session)` : "unchanged"}.`,
		`- Records: \`${job.dir}\``,
	);
	return `${out.join("\n")}\n`;
}
