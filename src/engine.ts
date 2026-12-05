import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Schema, Semaphore } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { configHash, makeProbeAgent, type Route, routeModels, snapshot } from "./agentdir.ts";
import type { Config, Paths } from "./config.ts";
import { leakHits } from "./events.ts";
import * as Improver from "./improver.ts";
import { Library, provenance, retiredReason } from "./library.ts";
import { type PiResult, runPi } from "./pi.ts";
import type { Limiter } from "./proxy.ts";
import { checkScripts, skillNames, validate } from "./surface.ts";
import type { Score, Task } from "./tasks.ts";
import { type Tree, treeDiff, treesEqual, under } from "./tree.ts";
import { mkdirp, readJson, readJsonAs, rmrf, writeJson, writeText } from "./util.ts";

const PROMPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "prompts");
const prompt = (name: string) => readFileSync(join(PROMPTS, `${name}.md`), "utf8");

const EMPTY_INDEX = "# Library index\n\n(empty)\n";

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
export const readRunMeta = (path: string): RunMeta | null => readJsonAs(Schema.NullOr(RunMeta), path, null);

/** An editor's changed overlay and the label of the run that probes it. */
interface Candidate {
	id: string;
	r: Improver.Outcome;
	probe: string;
}

export interface UsedEntry {
	entry: string;
	cited: boolean;
	containment: number;
	kept: boolean;
}

export interface TaskSummary {
	task: string;
	title: string;
	adoptedChanged: boolean;
	adopted: Tree;
	notes: Record<string, string>;
	/** A new library entry was written. */
	library: boolean;
	/** Share of the adopted harness's new lines found in each library entry. */
	provenance: Record<string, number>;
	used: UsedEntry[];
	revised: string[];
	retired: string[];
	skipped?: string;
}

export interface TrainOpts {
	/** The library editors read; null = the paper's w/o-library ablation. */
	library: Library | null;
	/** Reflect and update the library afterwards. False freezes it (held-out measurement). */
	write: boolean;
	/** Label prefix that keeps an ablation arm's runs and edits apart. */
	arm?: string;
}

/** A library entry counts as reused when at least this share of a candidate came from it. */
export const REUSE_MIN = 0.2;

/** The steps of one /learn, in order, for progress display. */
export const STAGES = ["reference", "propose", "probe", "compose", "check", "reflect", "merge", "verify"] as const;
export type Stage = (typeof STAGES)[number];

export interface JobDeps {
	paths: Paths;
	config: Config;
	worker: string;
	improver: string;
	limiter: Limiter;
	routes: Route[];
	/** What was applied before: the part of the harness this job may replace. */
	owned: Tree;
	log: (line: string) => void;
	/** Progress: which step is running, with a short human detail. */
	stage?: (stage: Stage, detail: string) => void;
}

export class Job {
	readonly dir: string;
	readonly snap: string;
	private runSlots = new Map<string, Semaphore.Semaphore>();
	private forbidden = new Set<string>();
	private existingSkills = new Set<string>();
	editorCost = 0;
	workerCost = 0;

	readonly id: string;
	readonly d: JobDeps;
	constructor(id: string, d: JobDeps) {
		this.id = id;
		this.d = d;
		this.dir = join(d.paths.work, id);
		this.snap = join(this.dir, "_snapshot");
		this.lib = new Library(join(d.paths.state, "library"));
		this.sessions = Improver.make({
			jobDir: this.dir,
			agentDir: d.paths.agentDir,
			model: d.improver,
			timeoutSec: d.config.editorTimeoutSec,
			piCommand: d.config.piCommand,
			route: (runId) => this.route(runId),
			slot: this.slot(d.improver),
			log: d.log,
			ran: (spec, o) => {
				this.editorCost += o.cost;
				this.ledger({ stage: spec.harness ? "edit" : "reflect", record: spec.record, cost: o.cost, rejected: o.validator.map((a) => a.length), fellBack: o.fellBack });
			},
		});
	}

	private readonly sessions: ReturnType<typeof Improver.make>;

	/** The persistent experience library R (shared by every /learn). */
	readonly lib: Library;

	init(): Effect.Effect<void, never, ChildProcessSpawner> {
		return Effect.gen({ self: this }, function* () {
			mkdirp(this.dir);
			yield* snapshot(this.d.paths.agentDir, this.snap, this.d.owned);
			for (const d of [join(this.snap, "skills"), join(homedir(), ".agents", "skills")])
				if (existsSync(d)) for (const n of readdirSync(d)) this.existingSkills.add(n);
			// Names from earlier jobs' training tasks stay forbidden in anything installed.
			for (const e of this.lib.entries()) for (const n of this.lib.names(e)) this.forbidden.add(n);
		});
	}

	ledger(row: Record<string, unknown>): void {
		mkdirp(this.d.paths.state);
		appendFileSync(join(this.d.paths.state, "ledger.jsonl"), `${JSON.stringify({ ts: new Date().toISOString(), job: this.id, ...row })}\n`);
	}

	/**
	 * Limits the pi processes per provider, on top of the limiter's cap on requests. A run's
	 * timeout counts from its process start, so a process started early would spend its time
	 * waiting in the limiter's queue and could time out before it gets a turn.
	 */
	private slot(model: string): Semaphore.Semaphore {
		const prov = model.split("/")[0];
		let s = this.runSlots.get(prov);
		if (!s) {
			s = Semaphore.makeUnsafe(Math.max(1, this.d.config.concurrency[prov] ?? 1));
			this.runSlots.set(prov, s);
		}
		return s;
	}

	private route(runId: string) {
		return (dir: string) => routeModels(dir, runId, this.d.limiter, this.d.routes);
	}

	// ------------------------------------------------------------ worker runs

	/** Run a task with the user's real pi + overlay. Idempotent by label within a job. */
	execute(task: Task, overlay: Tree, label: string): Effect.Effect<RunMeta, never, ChildProcessSpawner> {
		const rd = join(this.dir, "tasks", task.id, "runs", label);
		const metaPath = join(rd, "meta.json");
		const done = readRunMeta(metaPath);
		if (done) return Effect.succeed(done);
		return Effect.gen({ self: this }, function* () {
			const wd = join(this.dir, "scratch", task.id, label);
			rmrf(wd);
			const wsRoot = join(wd, "workspace");
			const cwd = yield* task.prepareWorkspace(wsRoot);
			const runId = `${task.id}.${label}`;
			yield* makeProbeAgent(this.snap, join(wd, "agent"), this.d.paths.agentDir, overlay, this.route(runId));
			this.d.log(`[${task.id}] ${label}: running`);
			mkdirp(rd);
			const r = yield* runPi({
				agentDir: join(wd, "agent"),
				cwd,
				prompt: task.prompt,
				model: this.d.worker,
				eventsPath: join(rd, "events.jsonl"),
				timeoutSec: this.d.config.workerTimeoutSec,
				command: this.d.config.piCommand,
			});
			const q = this.d.limiter.stats(runId);
			writeText(join(rd, "trajectory.md"), r.trajectory);
			writeText(join(rd, "deliverable.diff"), yield* task.deliverable(wsRoot));
			writeJson(join(rd, "harness.json"), overlay);
			const sub = relative(wsRoot, cwd);
			const touched = r.touchedPaths
				.map((p) => (isAbsolute(p) ? (p.startsWith(wsRoot) ? relative(wsRoot, p) : null) : normalize(join(sub, p))))
				.filter((p): p is string => !!p && !p.startsWith(".."));
			const meta: RunMeta = {
				label,
				task: task.id,
				model: this.d.worker,
				rc: r.rc,
				secs: r.secs,
				queueSecs: Math.round(q.queueMs / 100) / 10,
				requests: q.requests,
				cost: r.cost,
				toolCalls: r.toolCalls,
				toolErrors: r.toolErrors,
				tools: r.tools,
				firstInputTokens: r.firstInputTokens,
				outputTokens: r.outputTokens,
				modelErrors: r.modelErrors,
				system: r.system,
				skillReads: r.skillReads,
				skillScriptRuns: r.skillScriptRuns,
				touched,
				leaks: leakHits(`${r.trajectory}\n${r.final}`, task.hiddenMarkers),
				final: r.final,
			};
			// Retrospective grade (only for task folders with a check). Stored apart from
			// everything that is ever copied into a model's context.
			if (task.check) {
				const g: Score | null = yield* task.check(wsRoot);
				writeJson(join(this.dir, "grades", task.id, `${label}.json`), g);
			}
			writeJson(metaPath, meta);
			this.workerCost += r.cost;
			rmrf(wd);
			this.ledger({ stage: "run", task: task.id, label, rc: r.rc, secs: r.secs, queueSecs: meta.queueSecs, cost: r.cost });
			this.d.log(`[${task.id}] ${label}: rc=${r.rc} ${r.secs}s, ${r.toolCalls} tool calls${meta.queueSecs > 1 ? `, ${meta.queueSecs}s queued` : ""}`);
			return meta;
		}).pipe(this.slot(this.d.worker).withPermit);
	}

	grade(task: Task, label: string): Score | null {
		return readJson<Score | null>(join(this.dir, "grades", task.id, `${label}.json`), null);
	}

	private view(task: Task, label: string) {
		const rd = join(this.dir, "tasks", task.id, "runs", label);
		return {
			trajectory: readFileSync(join(rd, "trajectory.md"), "utf8"),
			deliverable: readFileSync(join(rd, "deliverable.diff"), "utf8"),
		};
	}

	// ------------------------------------------------------------ editors

	/** The rest of the user's pi configuration, as editors see it under `installed/`. */
	private installedContext(): Tree {
		const settings = readJson<Record<string, unknown>>(join(this.snap, "settings.json"), {});
		const pk = (settings.packages as unknown[] | undefined) ?? [];
		const pkNames = pk.map((p) => (typeof p === "string" ? p : ((p as { source?: string }).source ?? JSON.stringify(p))));
		const own = join(this.snap, "APPEND_SYSTEM.md");
		const lines = [
			"# The rest of the user's pi configuration (read-only; your overlay is added on top)",
			"",
			`- packages/extensions loaded: ${pkNames.join(", ") || "none"}`,
			`- defaultThinkingLevel: ${settings.defaultThinkingLevel ?? "default"}`,
			`- other skills already available: ${[...this.existingSkills].sort().join(", ") || "none"}`,
			`- the user's own APPEND_SYSTEM.md: ${existsSync(own) ? "yes, copied here as APPEND_SYSTEM.md" : "none"}`,
			"",
			"The tools the agent actually had are visible in the rollouts' [ACTION] lines.",
		];
		return { "installed/README.md": `${lines.join("\n")}\n`, ...(existsSync(own) ? { "installed/APPEND_SYSTEM.md": readFileSync(own, "utf8") } : {}) };
	}

	private validateTree(tree: Tree): string[] {
		return validate(tree, { forbidden: this.forbidden, existingSkills: this.existingSkills, alwaysOnMax: this.d.config.alwaysOnMax });
	}

	/** One editor session: edits `start` in place at `context/harness/`, with one validator retry. */
	private editor(
		scope: string,
		label: string,
		instructions: string,
		context: Tree,
		source: Improver.Spec["source"],
		start: Tree,
		markers: string[],
		checkNotes?: (notes: string, tree: Tree) => string[],
	): Effect.Effect<Improver.Outcome, Improver.LeakDetected, ChildProcessSpawner> {
		return this.sessions.run({
			record: join(scope, "edits", label),
			runId: `${scope}.${label}`.replace(/\//g, "."),
			label: `editor ${label}`,
			prompt: prompt("editor_common").replaceAll("{alwaysOnMax}", String(this.d.config.alwaysOnMax)) + "\n" + instructions,
			context: { ...context, ...this.installedContext() },
			source,
			harness: start,
			markers,
			check: (tree, notes) => Effect.map(checkScripts(tree), (scriptErrs) => [...this.validateTree(tree), ...scriptErrs, ...(checkNotes?.(notes, tree) ?? [])]),
		});
	}

	/** What an editor reads about a task: its prompt, runs, and the library (never the task's own entry). */
	private baseContext(task: Task, refs: string[], lib: Library | null): Tree {
		const ctx: Tree = { "task.md": task.prompt };
		if (task.original) ctx["rollouts/original-session.md"] = task.original;
		for (const lab of refs) {
			const v = this.view(task, lab);
			ctx[`rollouts/${lab}.md`] = v.trajectory;
			ctx[`deliverables/${lab}.diff`] = v.deliverable;
		}
		return { ...ctx, ...(lib ? lib.exportTree([task.id]) : { "library/INDEX.md": EMPTY_INDEX }) };
	}

	/** What a session sees of one candidate: its overlay, its diff, the editor's notes and its probe run. */
	private candidateFiles(task: Task, c: Candidate): Tree {
		const v = this.view(task, c.probe);
		return {
			...under("harness", c.r.tree),
			"diff.patch": treeDiff(this.d.owned, c.r.tree) || "(no change)",
			"notes.md": c.r.notes,
			"rollout.md": v.trajectory,
			"deliverable.diff": v.deliverable,
		};
	}

	// ------------------------------------------------------------ task-level recursion (k = 1)

	/**
	 * One task through Propose → Probe → Compose, then (harnessing level) Reflect and Update.
	 * `opts.library` null is the paper's w/o-library ablation: editors see an empty library and
	 * nothing is written. `opts.write` false freezes the library (held-out measurement).
	 */
	trainTask(task: Task, opts: TrainOpts = { library: this.lib, write: true }): Effect.Effect<TaskSummary, Improver.LeakDetected, ChildProcessSpawner> {
		return Effect.gen({ self: this }, function* () {
			const H = this.d.owned;
			const arm = opts.arm ?? "";
			const lib = opts.library;
			const scope = join("tasks", task.id, arm || "train");
			const st = (s: Stage, detail: string) => this.d.stage?.(s, detail);
			const base: TaskSummary = { task: task.id, title: task.title, adoptedChanged: false, adopted: H, notes: {}, library: false, provenance: {}, used: [], revised: [], retired: [] };
			st("reference", "replaying the task with your pi as it is");
			const ref = yield* this.execute(task, H, "ref1"); // shared by every arm: same harness, same task
			for (const s of ref.system.skills) if (!skillNames(H).includes(s)) this.existingSkills.add(s);
			const names = task.names(ref.touched);
			for (const n of names) this.forbidden.add(n);
			if (ref.rc === "timeout" || ref.modelErrors.length || !ref.toolCalls) {
				this.d.log(`[${task.id}] reference run unusable (rc=${ref.rc}, ${ref.modelErrors.length} model errors); skipping`);
				return { ...base, skipped: "reference run unusable" };
			}
			const visible = (lib?.entries() ?? []).filter((x) => x !== task.id).length;
			st("propose", visible ? `two editors study the run and ${visible} library entr${visible === 1 ? "y" : "ies"}` : "two editors study the run and propose changes");
			const source = (dst: string) => task.sourceForEditors(dst);
			const [inv, dom] = yield* Effect.all(
				(["inv", "dom"] as const).map((s) => this.editor(scope, `${s}1`, prompt(`propose_${s}`), this.baseContext(task, ["ref1"], lib), source, H, task.hiddenMarkers)),
				{ concurrency: "unbounded" },
			);
			const cands: Candidate[] = [];
			for (const [id, r] of [["inv1", inv], ["dom1", dom]] as const) {
				if (treesEqual(r.tree, H)) continue; // KEEP_BASE
				const same = cands.find((c) => treesEqual(c.r.tree, r.tree));
				cands.push({ id, r, probe: same ? same.probe : `${arm}probe_${id}` }); // identical candidates share one probe
			}
			const notes: Record<string, string> = { inv1: inv.notes, dom1: dom.notes };
			if (!cands.length) {
				this.d.log(`[${task.id}] both editors kept the base harness; nothing to compose`);
				return { ...base, notes };
			}
			const probes = [...new Set(cands.map((c) => c.probe))];
			let probed = 0;
			const probeMsg = () => `testing ${probes.length} candidate${probes.length > 1 ? "s" : ""} (${probed}/${probes.length})`;
			st("probe", probeMsg());
			yield* Effect.all(
				probes.map((p) =>
					this.execute(task, cands.find((c) => c.probe === p)!.r.tree, p).pipe(
						Effect.tap(() =>
							Effect.sync(() => {
								probed++;
								st("probe", probeMsg());
							}),
						),
					),
				),
				{ concurrency: "unbounded" },
			);
			st("compose", "keeping only the edits the runs support");
			const comp = yield* this.editor(
				scope,
				"compose1",
				prompt("compose").replaceAll("{j}", "1").replaceAll("{k}", "1"),
				{ ...this.baseContext(task, ["ref1"], lib), ...Object.assign({}, ...cands.map((c) => under(`pool/${c.id}`, this.candidateFiles(task, c)))) },
				source,
				H,
				task.hiddenMarkers,
			);
			notes.compose1 = comp.notes;
			const adopted = comp.tree; // k = 1: the composed harness is adopted directly
			writeJson(join(this.dir, scope, "adopted.json"), adopted);

			// How the library took part: cited by name, material reused (provenance), and whether
			// that material survived probe + compose into the adopted harness.
			const entries = (lib?.entries() ?? []).filter((x) => x !== task.id);
			const provAdopted = lib && !treesEqual(adopted, H) ? provenance(adopted, H, lib, entries) : {};
			const provCands = cands.map((c) => (lib ? provenance(c.r.tree, H, lib, entries) : {}));
			const cited = lib ? lib.cited([inv.notes, dom.notes, comp.notes].join("\n")) : [];
			const keptLines = comp.notes.split("\n").filter((l) => /^[\s>*`-]*(kept|revised)\b/i.test(l)).join("\n");
			const citedKept = lib ? lib.cited(keptLines) : [];
			const used: UsedEntry[] = entries
				.map((e) => {
					const containment = Math.max(0, ...provCands.map((pc) => pc[e] ?? 0));
					return { entry: e, cited: cited.includes(e), containment, kept: !treesEqual(adopted, H) && ((provAdopted[e] ?? 0) >= REUSE_MIN || citedKept.includes(e)) };
				})
				.filter((u) => u.cited || u.containment >= REUSE_MIN);
			const summary: TaskSummary = { ...base, adoptedChanged: !treesEqual(adopted, H), adopted, notes, provenance: provAdopted, used };
			if (!opts.write) return summary; // frozen library: no reflection, no update

			const reuse = cands.find((c) => treesEqual(c.r.tree, adopted));
			const finalLabel = treesEqual(adopted, H) ? "ref1" : reuse ? reuse.probe : `${arm}final1`;
			if (finalLabel === `${arm}final1`) {
				st("check", "running the merged fix once, to see it work as a whole");
				yield* this.execute(task, adopted, finalLabel);
			}
			st("reflect", used.length ? `writing down lessons; re-checking ${used.length} reused entr${used.length === 1 ? "y" : "ies"}` : "writing down the lessons the runs support");
			const refl = yield* this.reflect(task, cands, comp.notes, adopted, finalLabel, lib, used);
			if (lib) {
				const at = new Date().toISOString();
				for (const u of used) lib.recordUse(u.entry, { job: this.id, task: task.id, at, cited: u.cited, containment: u.containment, kept: u.kept });
				for (const [e, text] of Object.entries(refl.revisions)) {
					const why = retiredReason(text);
					lib.revise(e, text, this.id, task.id, why ? `retired: ${why}` : "revised with this task's evidence");
					summary.revised.push(e);
					if (why) {
						lib.retire(e, why);
						summary.retired.push(e);
					}
				}
				if (refl.experience) {
					lib.add(task.id, adopted, refl.experience, names, this.id, task.id);
					summary.library = true;
				}
				lib.writeIndex();
				this.ledger({ stage: "library", task: task.id, used: used.map((u) => u.entry), revised: summary.revised, retired: summary.retired, added: summary.library });
			}
			return summary;
		});
	}

	private reflect(
		task: Task,
		cands: Candidate[],
		composeNotes: string,
		adopted: Tree,
		finalLabel: string,
		lib: Library | null,
		used: UsedEntry[],
	): Effect.Effect<{ experience: string | null; revisions: Record<string, string> }, Improver.LeakDetected, ChildProcessSpawner> {
		const H = this.d.owned;
		const ref = this.view(task, "ref1");
		const fin = this.view(task, finalLabel);
		const record: Tree = {
			"task.md": task.prompt,
			...(task.original ? { "reference/original-session.md": task.original } : {}),
			"reference/ref1.rollout.md": ref.trajectory,
			"reference/ref1.deliverable.diff": ref.deliverable,
			...Object.assign({}, ...cands.map((c) => under(`candidates/${c.id}`, this.candidateFiles(task, c)))),
			"compose/compose1.notes.md": composeNotes,
			...under("adopted/harness", adopted),
			"adopted/diff.patch": treeDiff(H, adopted) || "(no change: the starting harness was kept)",
			"adopted/rollout.md": fin.trajectory,
			"adopted/deliverable.diff": fin.deliverable,
		};
		// Entries this task reused: editable copies the reflector may revise or retire.
		const before: Record<string, string> = {};
		const usedFiles: Tree = {};
		for (const u of used) {
			before[u.entry] = lib!.experience(u.entry);
			Object.assign(usedFiles, under(`${u.entry}/harness`, lib!.harness(u.entry)), {
				[`${u.entry}/EXPERIENCE.md`]: before[u.entry],
				[`${u.entry}/this_task_use.json`]: `${JSON.stringify(
					{
						cited_by_an_editor: u.cited,
						share_of_a_candidate_taken_from_it: u.containment,
						survived_into_adopted_harness: u.kept,
						history: lib!.stats(u.entry).uses,
					},
					null,
					1,
				)}\n`,
			});
		}
		const revisionPath = (e: string) => `context/library_used/${e}/EXPERIENCE.md`;
		return this.sessions
			.run({
				record: join("tasks", task.id, "edits", "reflect"),
				runId: `${task.id}.reflect`,
				label: `[${task.id}] reflector`,
				prompt: prompt("reflect"),
				context: { ...under("record", record), "library/INDEX.md": lib ? lib.indexText([task.id]) : EMPTY_INDEX, ...under("library_used", usedFiles) },
				markers: task.hiddenMarkers,
				outputs: ["EXPERIENCE.md", ...used.map((u) => revisionPath(u.entry))],
			})
			.pipe(
				Effect.map((o) => {
					const written = o.outputs["EXPERIENCE.md"];
					const experience = written?.trim() ? written : null;
					const revisions: Record<string, string> = {};
					for (const u of used) {
						const text = o.outputs[revisionPath(u.entry)] ?? "";
						// A revision must still be an experience note (or a retirement), not a wipe.
						if (text.trim() && text !== before[u.entry] && (/^##\s*Lessons/im.test(text) || retiredReason(text))) revisions[u.entry] = text;
					}
					this.d.log(`[${task.id}] reflector: ${experience ? "new entry" : "no new entry"}${Object.keys(revisions).length ? `, revised ${Object.keys(revisions).length}` : ""}`);
					return { experience, revisions };
				}),
			);
	}

	// ------------------------------------------------------------ one installable overlay

	consolidate(): Effect.Effect<Improver.Outcome, Improver.LeakDetected, ChildProcessSpawner> {
		this.d.stage?.("merge", "merging the lessons into one change for your pi");
		const entries = this.lib.entries();
		if (!entries.length) {
			return Effect.succeed({ tree: this.d.owned, notes: "KEEP_BASE -> the library has no supported lessons yet", outputs: {}, cost: 0, validator: [], fellBack: false });
		}
		return this.editor(
			"consolidate",
			"consolidate",
			prompt("consolidate"),
			this.lib.exportTree(),
			undefined,
			this.d.owned,
			[],
			(notes, tree) => (treesEqual(tree, this.d.owned) ? [] : checkConsolidateNotes(notes, entries)),
		);
	}

	/** Changed files in the real config since `before` (sessions and our own state excluded). */
	configChanges(before: Record<string, string>): string[] {
		const after = configHash(this.d.paths.agentDir);
		return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => before[k] !== after[k]).sort();
	}
}

const VERBS = new Set(["kept", "merged", "generalized", "dropped"]);
const HEDGE = /\b(plausible|untested|unsupported|unverified|speculative|without (?:a |any )?(?:rollout )?contrast|no (?:rollout )?contrast|not (?:yet )?(?:tested|exercised|observed))\b/i;

/**
 * Evidence gate for the consolidator: every component that survives must cite the library
 * entry whose rollout contrast supports it, and must not be hedged as unsupported.
 */
export function checkConsolidateNotes(notes: string, entries: string[]): string[] {
	const errs: string[] = [];
	const lines = notes.split("\n").map((l) => l.replace(/^[\s>*`-]+/, "").trim()).filter((l) => /^[A-Za-z_]+\s*->/.test(l));
	if (!lines.length) return ["<notes> has no decision lines (`kept|merged|generalized|dropped -> <component> -> <evidence>`)"];
	for (const l of lines) {
		const verb = l.split(/\s*->/)[0].toLowerCase();
		if (verb === "keep_base") continue;
		if (!VERBS.has(verb)) {
			errs.push(`notes: unknown decision \`${verb}\` in "${l.slice(0, 120)}"; use kept, merged, generalized or dropped`);
			continue;
		}
		if (verb === "dropped") continue;
		if (!entries.some((e) => l.includes(e)))
			errs.push(`notes: "${l.slice(0, 120)}" cites no library entry (${entries.join(", ")}); drop the component or cite the entry whose rollout contrast supports it`);
		const h = HEDGE.exec(l);
		if (h) errs.push(`notes: "${l.slice(0, 120)}" keeps a component described as "${h[0]}"; unsupported components must be dropped`);
	}
	return errs;
}
