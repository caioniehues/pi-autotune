import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { median } from "./stats.ts";
import { skillNames } from "./surface.ts";
import type { Score } from "./tasks.ts";
import type { Tree } from "./tree.ts";
import { type FsError, fsTry, readJsonAs, writeJsonSync, writeTextSync } from "./util.ts";

/*
 * The run records of one job. Each run of a task has a folder
 * `tasks/<task>/runs/<label>/` (events.jsonl, trajectory.md, deliverable.diff,
 * harness.json, meta.json) and, when the task has a check, a grade at
 * `grades/<task>/<label>.json`. Grades live apart from everything that is ever copied into
 * a model's context. meta.json is written last: a run without it has not finished.
 */

/** What one run measured, stored as runs/<label>/meta.json. */
export const RunMeta = Schema.Struct({
	label: Schema.String,
	task: Schema.String,
	model: Schema.String,
	rc: Schema.Union([Schema.Number, Schema.Literal("timeout"), Schema.Null]),
	secs: Schema.Number,
	queueSecs: Schema.Number,
	requests: Schema.Number,
	cost: Schema.Number,
	toolCalls: Schema.Number,
	toolErrors: Schema.Number,
	tools: Schema.Record(Schema.String, Schema.Number),
	firstInputTokens: Schema.NullOr(Schema.Number),
	outputTokens: Schema.Number,
	modelErrors: Schema.Array(Schema.String),
	system: Schema.Struct({ sections: Schema.Array(Schema.String), addendum: Schema.String, skills: Schema.Array(Schema.String), chars: Schema.Number }),
	skillReads: Schema.Number,
	skillScriptRuns: Schema.Number,
	touched: Schema.Array(Schema.String),
	leaks: Schema.Array(Schema.String),
	final: Schema.String,
});
export interface RunMeta extends Schema.Schema.Type<typeof RunMeta> {}

/** A run's stored meta.json, or null when the run has not finished (or its file is unreadable). */
export const readRunMeta = (path: string): Effect.Effect<RunMeta | null> => readJsonAs(Schema.NullOr(RunMeta), path, null);

/** A stored grade, grades/<task>/<label>.json. */
const ScoreFile = Schema.Struct({ passed: Schema.Number, total: Schema.Number, detail: Schema.optionalKey(Schema.String) });

/** The runs of one task under one overlay (an arm of a comparison), summed up. */
export interface ArmRow {
	n: number;
	graded: number;
	meanPct: number | null;
	perfect: number;
	runs: string[];
	medianSecs: number | null;
	medianFirstInput: number | null;
	timeouts: number;
	skillReads: number;
	overlayLoaded: number;
	leaks: number;
}

export class Runs {
	readonly jobDir: string;
	constructor(jobDir: string) {
		this.jobDir = jobDir;
	}

	dir(task: string, label: string): string {
		return join(this.jobDir, "tasks", task, "runs", label);
	}

	eventsPath(task: string, label: string): string {
		return join(this.dir(task, label), "events.jsonl");
	}

	meta(task: string, label: string): Effect.Effect<RunMeta | null> {
		return readRunMeta(join(this.dir(task, label), "meta.json"));
	}

	/** Null when the task has no check, or its check gave no score. */
	grade(task: string, label: string): Effect.Effect<Score | null> {
		return readJsonAs(Schema.NullOr(ScoreFile), join(this.jobDir, "grades", task, `${label}.json`), null);
	}

	/** What a model may read of a run. */
	view(task: string, label: string): Effect.Effect<{ trajectory: string; deliverable: string }, FsError> {
		const rd = this.dir(task, label);
		return fsTry(() => ({
			trajectory: readFileSync(join(rd, "trajectory.md"), "utf8"),
			deliverable: readFileSync(join(rd, "deliverable.diff"), "utf8"),
		}));
	}

	/** Store a finished run. `grade` undefined: the task has no check. */
	save(meta: RunMeta, files: { trajectory: string; deliverable: string; harness: Tree }, grade: Score | null | undefined): Effect.Effect<void, FsError> {
		const rd = this.dir(meta.task, meta.label);
		return fsTry(() => {
			writeTextSync(join(rd, "trajectory.md"), files.trajectory);
			writeTextSync(join(rd, "deliverable.diff"), files.deliverable);
			writeJsonSync(join(rd, "harness.json"), files.harness);
			if (grade !== undefined) writeJsonSync(join(this.jobDir, "grades", meta.task, `${meta.label}.json`), grade);
			writeJsonSync(join(rd, "meta.json"), meta);
		});
	}

	/**
	 * Runs `<prefix>_1` .. `<prefix>_<n>` of a task with `overlay`, summed up, and the
	 * graded runs' pass fractions. A missing or ungraded run is left out, not counted as zero.
	 */
	arm(task: string, prefix: string, n: number, overlay: Tree): Effect.Effect<[ArmRow, number[]]> {
		return Effect.gen({ self: this }, function* () {
			const metas: RunMeta[] = [];
			const fr: number[] = [];
			const runs: string[] = [];
			for (let i = 1; i <= n; i++) {
				const m = yield* this.meta(task, `${prefix}_${i}`);
				if (!m) continue;
				metas.push(m);
				const g = yield* this.grade(task, `${prefix}_${i}`);
				if (g) {
					fr.push(g.passed / g.total);
					runs.push(`${g.passed}/${g.total}`);
				} else runs.push("ungraded");
			}
			const head = (overlay["APPEND_SYSTEM.md"] ?? "").trim().split("\n")[0]?.slice(0, 60) ?? "";
			const sk = skillNames(overlay);
			return [
				{
					n: metas.length,
					graded: fr.length,
					meanPct: fr.length ? Math.round((1000 * fr.reduce((x, y) => x + y, 0)) / fr.length) / 10 : null,
					perfect: fr.filter((f) => f === 1).length,
					runs,
					medianSecs: median(metas.map((m) => m.secs - m.queueSecs)),
					medianFirstInput: median(metas.map((m) => m.firstInputTokens ?? 0)),
					timeouts: metas.filter((m) => m.rc === "timeout").length,
					skillReads: metas.reduce((x, m) => x + m.skillReads, 0),
					overlayLoaded: metas.filter((m) => (head || sk.length) && (!head || m.system.addendum.includes(head)) && sk.every((s) => m.system.skills.includes(s)))
						.length,
					leaks: metas.filter((m) => m.leaks.length).length,
				},
				fr,
			] satisfies [ArmRow, number[]];
		});
	}
}
