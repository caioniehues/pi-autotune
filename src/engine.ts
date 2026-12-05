import { appendFileSync, existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Schema, Semaphore } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { checkPiConfig, configHash, conflicts, makeProbeAgent, type PiConfigInvalid, type Route, routeModels, snapshot } from "./agentdir.ts";
import type { Config, Paths } from "./config.ts";
import { leakHits } from "./events.ts";
import * as Improver from "./improver.ts";
import { citations, Library, type UsedEntry } from "./library.ts";
import { runPi } from "./pi.ts";
import type { Limiter } from "./proxy.ts";
import { type RunMeta, Runs } from "./runs.ts";
import { checkScripts, skillNames, validate } from "./surface.ts";
import type { Task } from "./tasks.ts";
import { type Tree, treeDiff, treesEqual, under } from "./tree.ts";
import { exists, type FsError, fsTry, mkdirp, mkdirpSync, readJsonAs, readText, rmrf, writeJson } from "./util.ts";

const PROMPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "prompts");
const prompt = (name: string) => readText(join(PROMPTS, `${name}.md`));

/** The part of the user's settings.json that editors are told about. */
const SettingsFile = Schema.Struct({ packages: Schema.optionalKey(Schema.Array(Schema.Unknown)), defaultThinkingLevel: Schema.optionalKey(Schema.String) });

/** The editors that propose candidates for each task, one per prompt `propose_<name>.md`. */
const PROPOSERS = ["inv", "dom"] as const;

/**
 * The most worker runs `trainTask` makes for one task: the reference run, one probe per
 * proposer, and (when it writes to the library) the check run of the merged fix.
 */
export function maxTaskRuns(write: boolean): { reference: 1; probes: number; check: number; total: number } {
	const check = write ? 1 : 0;
	return { reference: 1, probes: PROPOSERS.length, check, total: 1 + PROPOSERS.length + check };
}

const EMPTY_INDEX = "# Library index\n\n(empty)\n";

/** An editor's changed overlay and the label of the run that probes it. */
interface Candidate {
	id: string;
	r: Improver.Outcome;
	probe: string;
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
	/** Every skill the worker already has outside the overlay, as editors are told. */
	private existingSkills = new Set<string>();
	/** The skill folders in the user's agent dir; `conflicts()` reports a clash with one of them. */
	private agentDirSkills = new Set<string>();
	improverCost = 0;
	workerCost = 0;

	readonly id: string;
	readonly d: JobDeps;
	constructor(id: string, d: JobDeps) {
		this.id = id;
		this.d = d;
		this.dir = join(d.paths.work, id);
		this.snap = join(this.dir, "_snapshot");
		this.lib = new Library(join(d.paths.state, "library"));
		this.runs = new Runs(this.dir);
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
				this.improverCost += o.cost;
				return this.ledger({
					stage: spec.harness ? "edit" : "reflect",
					record: spec.record,
					cost: o.cost,
					rejected: o.validator.map((a) => a.length),
					fellBack: o.fellBack,
				});
			},
		});
	}

	private readonly sessions: ReturnType<typeof Improver.make>;

	/** The persistent library R (shared by every /learn). */
	readonly lib: Library;
	readonly runs: Runs;

	init(): Effect.Effect<void, FsError | PiConfigInvalid, ChildProcessSpawner> {
		return Effect.gen({ self: this }, function* () {
			yield* mkdirp(this.dir);
			yield* snapshot(this.d.paths.agentDir, this.snap, this.d.owned);
			yield* checkPiConfig(this.snap);
			yield* fsTry(() => {
				const own = join(this.snap, "skills");
				if (existsSync(own)) for (const n of readdirSync(own)) this.existingSkills.add(n), this.agentDirSkills.add(n);
				const shared = join(homedir(), ".agents", "skills");
				if (existsSync(shared)) for (const n of readdirSync(shared)) this.existingSkills.add(n);
			});
			// Names from earlier jobs' training tasks stay forbidden in anything installed.
			for (const e of yield* this.lib.entries()) for (const n of yield* this.lib.names(e)) this.forbidden.add(n);
		});
	}

	ledger(row: Record<string, unknown>): Effect.Effect<void, FsError> {
		return fsTry(() => {
			mkdirpSync(this.d.paths.state);
			appendFileSync(join(this.d.paths.state, "ledger.jsonl"), `${JSON.stringify({ ts: new Date().toISOString(), job: this.id, ...row })}\n`);
		});
	}

	/**
	 * Limits the pi processes per provider, on top of the limiter's cap on requests. A run's
	 * timeout counts from its process start, so a process started early would spend its time
	 * waiting in the limiter's queue and could time out before it gets a turn. Worker runs and
	 * improver sessions on one provider share its slots, as they share its `concurrency` cap.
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
	execute(task: Task, overlay: Tree, label: string): Effect.Effect<RunMeta, FsError, ChildProcessSpawner> {
		return Effect.flatMap(this.runs.meta(task.id, label), (done) => (done ? Effect.succeed(done) : this.run(task, overlay, label)));
	}

	private run(task: Task, overlay: Tree, label: string): Effect.Effect<RunMeta, FsError, ChildProcessSpawner> {
		return Effect.gen({ self: this }, function* () {
			const wd = join(this.dir, "scratch", task.id, label);
			yield* rmrf(wd);
			const wsRoot = join(wd, "workspace");
			const cwd = yield* task.prepareWorkspace(wsRoot);
			const runId = `${task.id}.${label}`;
			yield* makeProbeAgent(this.snap, join(wd, "agent"), this.d.paths.agentDir, overlay, this.route(runId));
			this.d.log(`[${task.id}] ${label}: running`);
			yield* mkdirp(this.runs.dir(task.id, label));
			const r = yield* runPi({
				agentDir: join(wd, "agent"),
				cwd,
				prompt: task.prompt,
				model: this.d.worker,
				eventsPath: this.runs.eventsPath(task.id, label),
				timeoutSec: this.d.config.workerTimeoutSec,
				command: this.d.config.piCommand,
			});
			const q = this.d.limiter.stats(runId);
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
			const deliverable = yield* task.deliverable(wsRoot);
			// Retrospective grade, only for task folders with a check.
			const grade = task.check ? yield* task.check(wsRoot) : undefined;
			yield* this.runs.save(meta, { trajectory: r.trajectory, deliverable, harness: overlay }, grade);
			this.workerCost += r.cost;
			yield* rmrf(wd);
			yield* this.ledger({ stage: "run", task: task.id, label, rc: r.rc, secs: r.secs, queueSecs: meta.queueSecs, cost: r.cost });
			this.d.log(`[${task.id}] ${label}: rc=${r.rc} ${r.secs}s, ${r.toolCalls} tool calls${meta.queueSecs > 1 ? `, ${meta.queueSecs}s queued` : ""}`);
			return meta;
		}).pipe(this.slot(this.d.worker).withPermit);
	}

	// ------------------------------------------------------------ editors

	/** The rest of the user's pi configuration, as editors see it under `installed/`. */
	private installedContext(): Effect.Effect<Tree, FsError> {
		return Effect.gen({ self: this }, function* () {
			const settings = yield* readJsonAs(SettingsFile, join(this.snap, "settings.json"), {});
			const pkNames = (settings.packages ?? []).map((p) =>
				typeof p === "string" ? p : p && typeof p === "object" && "source" in p && typeof p.source === "string" ? p.source : JSON.stringify(p),
			);
			const own = join(this.snap, "APPEND_SYSTEM.md");
			const ownText = (yield* exists(own)) ? yield* readText(own) : null;
			const lines = [
				"# The rest of the user's pi configuration (read-only; your overlay is added on top)",
				"",
				`- packages/extensions loaded: ${pkNames.join(", ") || "none"}`,
				`- defaultThinkingLevel: ${settings.defaultThinkingLevel ?? "default"}`,
				`- other skills already available: ${[...this.existingSkills].sort().join(", ") || "none"}`,
				`- the user's own APPEND_SYSTEM.md: ${ownText !== null ? "yes, copied here as APPEND_SYSTEM.md" : "none"}`,
				"",
				"The tools the agent actually had are visible in the rollouts' [ACTION] lines.",
			];
			return { "installed/README.md": `${lines.join("\n")}\n`, ...(ownText !== null ? { "installed/APPEND_SYSTEM.md": ownText } : {}) };
		});
	}

	/**
	 * Every problem with an overlay. `conflicts()` checks the user's agent dir; the validator's
	 * skill check covers only the skills `conflicts()` cannot see (~/.agents/skills, skills from
	 * packages and projects), so each clash is reported once.
	 */
	private validateTree(tree: Tree): Effect.Effect<string[]> {
		const elsewhere = new Set([...this.existingSkills].filter((n) => !this.agentDirSkills.has(n)));
		return Effect.map(conflicts(this.snap, tree, {}), (clash) => [
			...validate(tree, { forbidden: this.forbidden, existingSkills: elsewhere, alwaysOnMax: this.d.config.alwaysOnMax }),
			// The snapshot holds the user's config without the owned overlay.
			...clash.map((rel) => `${rel}: the user's pi already has this, so the overlay cannot add it; choose another name`),
		]);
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
	): Effect.Effect<Improver.Outcome, Improver.LeakDetected | FsError, ChildProcessSpawner> {
		return Effect.gen({ self: this }, function* () {
			const common = yield* prompt("editor_common");
			const installed = yield* this.installedContext();
			return yield* this.sessions.run({
				record: join(scope, "edits", label),
				runId: `${scope}.${label}`.replace(/\//g, "."),
				label: `editor ${label}`,
				prompt: common.replaceAll("{alwaysOnMax}", String(this.d.config.alwaysOnMax)) + "\n" + instructions,
				context: { ...context, ...installed },
				source,
				harness: start,
				markers,
				check: (tree, notes) =>
					Effect.zipWith(checkScripts(tree), this.validateTree(tree), (scriptErrs, treeErrs) => [
						...treeErrs,
						...scriptErrs,
						...(checkNotes?.(notes, tree) ?? []),
					]),
			});
		});
	}

	/** What an editor reads about a task: its prompt, runs, and the library (never the task's own entry). */
	private baseContext(task: Task, refs: string[], lib: Library | null): Effect.Effect<Tree, FsError> {
		return Effect.gen({ self: this }, function* () {
			const ctx: Tree = { "task.md": task.prompt };
			if (task.original) ctx["rollouts/original-session.md"] = task.original;
			for (const lab of refs) {
				const v = yield* this.runs.view(task.id, lab);
				ctx[`rollouts/${lab}.md`] = v.trajectory;
				ctx[`deliverables/${lab}.diff`] = v.deliverable;
			}
			return { ...ctx, ...(lib ? yield* lib.exportTree([task.id]) : { "library/INDEX.md": EMPTY_INDEX }) };
		});
	}

	/** What a session sees of one candidate: its overlay, its diff, the editor's notes and its probe run. */
	private candidateFiles(task: Task, c: Candidate): Effect.Effect<Tree, FsError> {
		return Effect.map(this.runs.view(task.id, c.probe), (v) => ({
			...under("harness", c.r.tree),
			"diff.patch": treeDiff(this.d.owned, c.r.tree) || "(no change)",
			"notes.md": c.r.notes,
			"rollout.md": v.trajectory,
			"deliverable.diff": v.deliverable,
		}));
	}

	/** The candidates' files, each under `<prefix>/<candidate id>/`. */
	private candidatesUnder(prefix: string, task: Task, cands: Candidate[]): Effect.Effect<Tree, FsError> {
		return Effect.map(
			Effect.forEach(cands, (c) => Effect.map(this.candidateFiles(task, c), (f) => under(`${prefix}/${c.id}`, f))),
			(trees) => Object.assign({}, ...trees),
		);
	}

	// ------------------------------------------------------------ task-level recursion (k = 1)

	/**
	 * One task through Propose → Probe → Compose, then (harnessing level) Reflect and Update.
	 * `opts.library` null is the paper's w/o-library ablation: editors see an empty library and
	 * nothing is written. `opts.write` false freezes the library (held-out measurement).
	 */
	trainTask(
		task: Task,
		opts: TrainOpts = { library: this.lib, write: true },
	): Effect.Effect<TaskSummary, Improver.LeakDetected | FsError, ChildProcessSpawner> {
		return Effect.gen({ self: this }, function* () {
			const H = this.d.owned;
			const arm = opts.arm ?? "";
			const lib = opts.library;
			const scope = join("tasks", task.id, arm || "train");
			const st = (s: Stage, detail: string) => this.d.stage?.(s, detail);
			const base: TaskSummary = {
				task: task.id,
				title: task.title,
				adoptedChanged: false,
				adopted: H,
				notes: {},
				library: false,
				provenance: {},
				used: [],
				revised: [],
				retired: [],
			};
			st("reference", "replaying the task with your pi as it is");
			const ref = yield* this.execute(task, H, "ref1"); // shared by every arm: same harness, same task
			for (const s of ref.system.skills) if (!skillNames(H).includes(s)) this.existingSkills.add(s);
			const names = yield* task.names(ref.touched);
			for (const n of names) this.forbidden.add(n);
			if (ref.rc === "timeout" || ref.modelErrors.length || !ref.toolCalls) {
				this.d.log(`[${task.id}] reference run unusable (rc=${ref.rc}, ${ref.modelErrors.length} model errors); skipping`);
				return { ...base, skipped: "reference run unusable" };
			}
			const entries = lib ? yield* lib.entries() : [];
			const visible = entries.filter((x) => x !== task.id).length;
			const editors = `${PROPOSERS.length} editors`;
			st(
				"propose",
				visible ? `${editors} study the run and ${visible} library entr${visible === 1 ? "y" : "ies"}` : `${editors} study the run and propose changes`,
			);
			const source = (dst: string) => task.sourceForEditors(dst);
			const context = yield* this.baseContext(task, ["ref1"], lib);
			const proposals = yield* Effect.forEach(
				PROPOSERS,
				(s) => Effect.flatMap(prompt(`propose_${s}`), (instructions) => this.editor(scope, `${s}1`, instructions, context, source, H, task.hiddenMarkers)),
				{ concurrency: "unbounded" },
			);
			const cands: Candidate[] = [];
			const notes: Record<string, string> = {};
			for (const [i, r] of proposals.entries()) {
				const id = `${PROPOSERS[i]}1`;
				notes[id] = r.notes;
				if (treesEqual(r.tree, H)) continue; // KEEP_BASE
				const same = cands.find((c) => treesEqual(c.r.tree, r.tree));
				cands.push({ id, r, probe: same ? same.probe : `${arm}probe_${id}` }); // identical candidates share one probe
			}
			if (!cands.length) {
				this.d.log(`[${task.id}] every editor kept the base harness; nothing to compose`);
				return { ...base, notes };
			}
			const probes = [...new Set(cands.map((c) => c.probe))];
			let probed = 0;
			const probeMsg = () => `testing ${probes.length} candidate${probes.length > 1 ? "s" : ""} (${probed}/${probes.length})`;
			st("probe", probeMsg());
			yield* Effect.forEach(
				probes,
				(p) =>
					this.execute(task, cands.find((c) => c.probe === p)!.r.tree, p).pipe(
						Effect.tap(() =>
							Effect.sync(() => {
								probed++;
								st("probe", probeMsg());
							}),
						),
					),
				{ concurrency: "unbounded" },
			);
			st("compose", "keeping only the edits the runs support");
			const composeInstructions = (yield* prompt("compose")).replaceAll("{j}", "1").replaceAll("{k}", "1");
			const pool = yield* this.candidatesUnder("pool", task, cands);
			const comp = yield* this.editor(scope, "compose1", composeInstructions, { ...context, ...pool }, source, H, task.hiddenMarkers);
			notes.compose1 = comp.notes;
			const adopted = comp.tree; // k = 1: the composed harness is adopted directly
			yield* writeJson(join(this.dir, scope, "adopted.json"), adopted);

			const reuse = lib
				? yield* lib.assessReuse({
						task: task.id,
						base: H,
						candidates: cands.map((c) => c.r.tree),
						adopted,
						citations: citations(
							entries,
							proposals.map((r) => r.notes),
							comp.notes,
						),
					})
				: { used: [], provenance: {} };
			const used = reuse.used;
			const summary: TaskSummary = { ...base, adoptedChanged: !treesEqual(adopted, H), adopted, notes, provenance: reuse.provenance, used };
			if (!opts.write) return summary; // frozen library: no reflection, no update

			const same = cands.find((c) => treesEqual(c.r.tree, adopted));
			const finalLabel = treesEqual(adopted, H) ? "ref1" : same ? same.probe : `${arm}final1`;
			if (finalLabel === `${arm}final1`) {
				st("check", "running the merged fix once, to see it work as a whole");
				yield* this.execute(task, adopted, finalLabel);
			}
			st(
				"reflect",
				used.length
					? `writing down lessons; re-checking ${used.length} reused entr${used.length === 1 ? "y" : "ies"}`
					: "writing down the lessons the runs support",
			);
			const refl = yield* this.reflect(task, cands, comp.notes, adopted, finalLabel, lib, used);
			if (lib) {
				const u = yield* lib.update({ job: this.id, task: task.id, used, rewrites: refl.rewrites, experience: refl.experience, adopted, names });
				Object.assign(summary, { revised: u.revised, retired: u.retired, library: u.added });
				yield* this.ledger({ stage: "library", task: task.id, used: used.map((x) => x.entry), revised: u.revised, retired: u.retired, added: u.added });
				this.d.log(
					`[${task.id}] library: ${u.added ? "new entry" : "no new entry"}${u.revised.length ? `, revised ${u.revised.length}` : ""}${u.retired.length ? `, retired ${u.retired.length}` : ""}`,
				);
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
	): Effect.Effect<{ experience: string | null; rewrites: Record<string, string> }, Improver.LeakDetected | FsError, ChildProcessSpawner> {
		return Effect.gen({ self: this }, function* () {
			const H = this.d.owned;
			const ref = yield* this.runs.view(task.id, "ref1");
			const fin = yield* this.runs.view(task.id, finalLabel);
			const record: Tree = {
				"task.md": task.prompt,
				...(task.original ? { "reference/original-session.md": task.original } : {}),
				"reference/ref1.rollout.md": ref.trajectory,
				"reference/ref1.deliverable.diff": ref.deliverable,
				...(yield* this.candidatesUnder("candidates", task, cands)),
				"compose/compose1.notes.md": composeNotes,
				...under("adopted/harness", adopted),
				"adopted/diff.patch": treeDiff(H, adopted) || "(no change: the starting harness was kept)",
				"adopted/rollout.md": fin.trajectory,
				"adopted/deliverable.diff": fin.deliverable,
			};
			// Entries this task reused: editable copies the reflector may revise or retire.
			const usedFiles: Tree = {};
			if (lib)
				for (const u of used) {
					Object.assign(usedFiles, under(`${u.entry}/harness`, yield* lib.harness(u.entry)), {
						[`${u.entry}/EXPERIENCE.md`]: yield* lib.experience(u.entry),
						[`${u.entry}/this_task_use.json`]: `${JSON.stringify(
							{
								cited_by_an_editor: u.cited,
								share_of_a_candidate_taken_from_it: u.containment,
								survived_into_adopted_harness: u.kept,
								history: (yield* lib.stats(u.entry)).uses,
							},
							null,
							1,
						)}\n`,
					});
				}
			const rewritePath = (e: string) => `context/library_used/${e}/EXPERIENCE.md`;
			const o = yield* this.sessions.run({
				record: join("tasks", task.id, "edits", "reflect"),
				runId: `${task.id}.reflect`,
				label: `[${task.id}] reflector`,
				prompt: yield* prompt("reflect"),
				context: { ...under("record", record), "library/INDEX.md": lib ? yield* lib.indexText([task.id]) : EMPTY_INDEX, ...under("library_used", usedFiles) },
				markers: task.hiddenMarkers,
				outputs: ["EXPERIENCE.md", ...used.map((u) => rewritePath(u.entry))],
			});
			const written = o.outputs["EXPERIENCE.md"];
			const rewrites: Record<string, string> = {};
			for (const u of used) if (o.outputs[rewritePath(u.entry)] !== undefined) rewrites[u.entry] = o.outputs[rewritePath(u.entry)];
			return { experience: written?.trim() ? written : null, rewrites };
		});
	}

	// ------------------------------------------------------------ one installable overlay

	consolidate(): Effect.Effect<Improver.Outcome, Improver.LeakDetected | FsError, ChildProcessSpawner> {
		return Effect.gen({ self: this }, function* () {
			this.d.stage?.("merge", "merging the lessons into one change for your pi");
			const entries = yield* this.lib.entries();
			if (!entries.length)
				return { tree: this.d.owned, notes: "KEEP_BASE -> the library has no supported lessons yet", outputs: {}, cost: 0, validator: [], fellBack: false };
			return yield* this.editor(
				"consolidate",
				"consolidate",
				yield* prompt("consolidate"),
				yield* this.lib.exportTree(),
				undefined,
				this.d.owned,
				[],
				(notes, tree) => (treesEqual(tree, this.d.owned) ? [] : checkConsolidateNotes(notes, entries)),
			);
		});
	}

	/** Changed files in the real config since `before` (sessions and our own state excluded). */
	configChanges(before: Record<string, string>): Effect.Effect<string[], FsError> {
		return Effect.map(configHash(this.d.paths.agentDir), (after) =>
			[...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => before[k] !== after[k]).sort(),
		);
	}
}

const VERBS = new Set(["kept", "merged", "generalized", "dropped"]);
const HEDGE =
	/\b(plausible|untested|unsupported|unverified|speculative|without (?:a |any )?(?:rollout )?contrast|no (?:rollout )?contrast|not (?:yet )?(?:tested|exercised|observed))\b/i;

/**
 * Evidence gate for the consolidator: every component that survives must cite the library
 * entry whose rollout contrast supports it, and must not be hedged as unsupported.
 */
export function checkConsolidateNotes(notes: string, entries: string[]): string[] {
	const errs: string[] = [];
	const lines = notes
		.split("\n")
		.map((l) => l.replace(/^[\s>*`-]+/, "").trim())
		.filter((l) => /^[A-Za-z_]+\s*->/.test(l));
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
			errs.push(
				`notes: "${l.slice(0, 120)}" cites no library entry (${entries.join(", ")}); drop the component or cite the entry whose rollout contrast supports it`,
			);
		const h = HEDGE.exec(l);
		if (h) errs.push(`notes: "${l.slice(0, 120)}" keeps a component described as "${h[0]}"; unsupported components must be dropped`);
	}
	return errs;
}
