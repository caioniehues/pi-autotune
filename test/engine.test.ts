import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Cause, Effect, Exit, Fiber, Scope } from "effect";
import { DEFAULTS, type Paths } from "../src/config.ts";
import { Job } from "../src/engine.ts";
import { maxWorkerRuns, runJob } from "../src/job.ts";
import { citations, citedIn, containment, domainOf, Library, provenance, retiredReason } from "../src/library.ts";
import * as Limiter from "../src/proxy.ts";
import { AppLayer, type AppServices } from "../src/runtime.ts";
import { loadFolderTasks } from "../src/tasks.ts";
import type { Tree } from "../src/tree.ts";
import { ablateLibrary } from "../src/verify.ts";
import { tempDirs } from "./tmp.ts";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fake-pi.mjs");
const tmp = tempDirs("pi-autotune-eng-");
const go = <A, E>(e: Effect.Effect<A, E, AppServices>) => Effect.runPromise(e.pipe(Effect.provide(AppLayer)));
const sync = <A, E>(e: Effect.Effect<A, E>): A => Effect.runSync(e);

function task(root: string, name: string, text: string): string {
	const d = join(root, name);
	mkdirSync(join(d, "workspace"), { recursive: true });
	writeFileSync(join(d, "task.md"), text);
	writeFileSync(join(d, "workspace", "README.txt"), "a tiny project\n");
	// Retrospective grader: passes only when the agent checked its work.
	writeFileSync(
		join(d, "check"),
		'#!/bin/sh\nif [ -f "$1/checked.txt" ]; then echo \'{"passed": 1, "total": 1}\'; else echo \'{"passed": 0, "total": 1}\'; fi\n',
		{ mode: 0o755 },
	);
	return d;
}

async function newJob(id: string, state?: Paths) {
	const agent = state?.agentDir ?? tmp();
	writeFileSync(join(agent, "settings.json"), "{}");
	const paths: Paths = state ?? { agentDir: agent, state: join(agent, "pi-autotune"), work: tmp() };
	// The limiter lives until the test closes this scope.
	const scope = Scope.makeUnsafe();
	const limiter = await go(Limiter.make(() => 1).pipe(Scope.provide(scope)));
	const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
	const log: string[] = [];
	const stages: string[] = [];
	const job = new Job(id, {
		paths,
		config: { ...DEFAULTS, concurrency: { fake: 1 }, piCommand: [process.execPath, FAKE] },
		worker: "fake/worker",
		improver: "fake/improver",
		limiter,
		routes: [],
		owned: {},
		log: (l) => log.push(l),
		stage: (s) => stages.push(s),
	});
	await go(job.init());
	return { job, close, paths, log, stages };
}

test("library units: containment, provenance, domain, reuse assessment, update and retirement", () => {
	assert.equal(containment("keep\nRun the program before saying done.\n", "keep\n", "Run the program before saying done.\n"), 1);
	assert.equal(containment("A brand new and different line here.\n", "", "Run the program before saying done.\n"), 0);
	assert.equal(domainOf("## Domain\nPython CLI tools\n"), "python-cli-tools");
	assert.equal(domainOf("no domain"), "general");
	assert.equal(retiredReason("## Status\nretired: contradicted by t9\n"), "contradicted by t9");
	assert.equal(retiredReason("## Status\nactive\n"), null);
	const lib = new Library(tmp());
	const exp = "## Domain\nx\n\n## Situation\ns\n\n## Lessons\n1. l\n";
	const assess = (o: { task: string; base: Tree; candidates: Tree[]; adopted: Tree; editorNotes: string[]; composeNotes: string }) =>
		sync(lib.assessReuse({ ...o, citations: citations(sync(lib.entries()), o.editorNotes, o.composeNotes) }));
	const added = sync(
		lib.update({
			job: "j",
			task: "e1",
			used: [],
			rewrites: {},
			experience: exp,
			adopted: { "skills/a/SKILL.md": "---\nname: a\n---\nRun the program on a real input first.\n" },
			names: [],
		}),
	);
	assert.deepEqual(added, { revised: [], retired: [], added: true });
	assert.deepEqual(
		sync(lib.update({ job: "j", task: "e2", used: [], rewrites: {}, experience: null, adopted: {}, names: [] })).added,
		false,
		"no experience, no entry",
	);
	assert.deepEqual(sync(lib.entries()), ["e1"]);
	// Same skill copied under a new name still counts as taken from the entry.
	const copied = { "skills/b/SKILL.md": "---\nname: b\n---\nRun the program on a real input first.\n" };
	assert.equal(provenance(copied, {}, sync(lib.entries()), (e) => sync(lib.harness(e))).e1, 1);
	assert.deepEqual(citedIn(sync(lib.entries()), "reused e1 -> skill"), ["e1"]);
	assert.deepEqual(citedIn(sync(lib.entries()), "reused e10 -> skill"), []);
	const reuse = assess({ task: "t2", base: {}, candidates: [copied], adopted: copied, editorNotes: ["reused e1 -> skill"], composeNotes: "kept -> skill" });
	assert.deepEqual(reuse.used, [{ entry: "e1", cited: true, containment: 1, kept: true }]);
	assert.deepEqual(reuse.provenance, { e1: 1 });
	assert.deepEqual(
		assess({ task: "t3", base: {}, candidates: [copied], adopted: {}, editorNotes: [], composeNotes: "" }).used,
		[{ entry: "e1", cited: false, containment: 1, kept: false }],
		"material that did not reach the adopted harness was not kept",
	);
	assert.deepEqual(
		assess({ task: "e1", base: {}, candidates: [copied], adopted: copied, editorNotes: ["e1"], composeNotes: "" }).used,
		[],
		"a task never assesses its own entry",
	);
	// Kept: material from the entry is at least REUSE_MIN of the adopted harness, or the composer kept what it cited.
	const own = (n: number) => Array.from({ length: n }, (_, i) => `A new line of our own, number ${i}.`);
	const fifth = { "skills/b/SKILL.md": ["Run the program on a real input first.", ...own(4)].join("\n") };
	const kept = (adopted: Tree, composeNotes: string, editorNotes = ["reused e1"]) =>
		assess({ task: "t4", base: {}, candidates: [adopted], adopted, editorNotes, composeNotes }).used.map((u) => u.kept);
	assert.deepEqual(kept(fifth, ""), [true], "exactly REUSE_MIN of the new lines came from the entry");
	assert.deepEqual(kept(fifth, "", ["nothing cited"]), [true], "an entry is used when exactly REUSE_MIN of a candidate came from it, cited or not");
	const mine = { "x.md": own(5).join("\n") };
	assert.deepEqual(kept(mine, ""), [false], "cited, changed, but nothing taken and not kept by the composer");
	assert.deepEqual(kept(mine, "kept -> skill from e1"), [true]);
	assert.deepEqual(kept(mine, "  - kept -> skill from e1"), [true]);
	assert.deepEqual(kept(mine, "kept -> skill from e1\nkept -> another line"), [true], "kept lines stay separate");
	assert.deepEqual(kept(mine, "dropped -> e1, not kept"), [false], "only a line that starts with kept or revised counts");
	assert.deepEqual(kept(mine, "kept -> skill", ["see e1", "more"]), [false], "notes are separate lines when cited");
	assert.deepEqual(
		assess({ task: "t4", base: {}, candidates: [mine], adopted: mine, editorNotes: ["e10"], composeNotes: "" }).used,
		[],
		"an entry neither cited nor taken from is not used",
	);
	// Rewrites that wipe the entry, leave it unchanged, or drop its lessons are ignored.
	const ignored = sync(lib.update({ job: "j", task: "t2", used: reuse.used, rewrites: { e1: "" }, experience: null, adopted: {}, names: [] }));
	assert.deepEqual(ignored.revised, []);
	assert.deepEqual(sync(lib.update({ job: "j", task: "t2", used: [], rewrites: { e1: exp }, experience: null, adopted: {}, names: [] })).revised, []);
	assert.deepEqual(sync(lib.update({ job: "j", task: "t2", used: [], rewrites: { e1: "just a note" }, experience: null, adopted: {}, names: [] })).revised, []);
	assert.equal(sync(lib.stats("e1")).uses.length, 1, "each use is recorded");
	const revised = sync(
		lib.update({ job: "j", task: "t2", used: [], rewrites: { e1: `${exp}\n## History\n- t2 confirmed it\n` }, experience: null, adopted: {}, names: [] }),
	);
	assert.deepEqual(revised, { revised: ["e1"], retired: [], added: false });
	assert.ok(existsSync(join(lib.dir, "e1", "EXPERIENCE.v1.md")), "the old text is kept");
	assert.equal(sync(lib.stats("e1")).revisions.at(-1)?.summary, "revised with this task's evidence");
	assert.deepEqual(
		sync(
			lib.update({
				job: "j",
				task: "t2",
				used: [],
				rewrites: { e1: "## Domain\nx\n\n##  Lessons\n1. spaced heading\n" },
				experience: null,
				adopted: {},
				names: [],
			}),
		).revised,
		["e1"],
		"a Lessons heading may have extra spaces",
	);
	const retired = sync(
		lib.update({ job: "j", task: "t3", used: [], rewrites: { e1: `${exp}\n## Status\nretired: superseded\n` }, experience: null, adopted: {}, names: [] }),
	);
	assert.deepEqual(retired, { revised: ["e1"], retired: ["e1"], added: false });
	assert.deepEqual(sync(lib.entries()), []);
	assert.ok(existsSync(join(lib.dir, "_archive", "e1", "EXPERIENCE.md")), "retired entries are archived, not deleted");
	assert.equal(sync(lib.stats("_archive/e1")).retiredReason, "superseded");
	assert.equal(sync(lib.stats("_archive/e1")).revisions.at(-1)?.summary, "retired: superseded");
});

test("harnessing-level recursion end to end: discover, store, reuse, revise, retire, ablate", async () => {
	const root = tmp();
	const { job, close, paths, stages } = await newJob("job-a");
	try {
		const [t1] = sync(loadFolderTasks([task(root, "t1", "Write a script. DISCOVER\n")]));
		const s1 = await go(job.trainTask(t1));
		assert.ok(s1.adoptedChanged && s1.library, "task 1 adopted a change and wrote an entry");
		assert.deepEqual(s1.used, [], "nothing to reuse yet");
		assert.deepEqual(sync(job.lib.entries()), ["t1"]);
		assert.equal(sync(job.lib.stats("t1")).domain, "script-delivery");
		// The adopted harness equals the probed candidate, so its probe is reused: no "final" run.
		assert.deepEqual([...new Set(stages)], ["reference", "propose", "probe", "compose", "reflect"]);

		// Task 2 has no hint: only the library can bring the fix.
		const [t2] = sync(loadFolderTasks([task(root, "t2", "Write another script.\n")]));
		const s2 = await go(job.trainTask(t2));
		assert.equal(s2.used.length, 1);
		assert.deepEqual(s2.used[0], { entry: "t1", cited: true, containment: 1, kept: true });
		assert.equal(s2.provenance.t1, 1, "the adopted harness came from the library entry");
		assert.deepEqual(s2.revised, ["t1"], "the reflector revised the reused entry");
		const st = sync(job.lib.stats("t1"));
		assert.equal(st.uses.length, 1);
		assert.equal(st.uses[0].task, "t2");
		assert.equal(st.revisions.length, 1);
		assert.match(sync(job.lib.experience("t1")), /## History\n- this task: confirmed/);
		assert.ok(existsSync(join(job.lib.dir, "t1", "EXPERIENCE.v1.md")), "the previous version is kept");
		const index = readFileSync(join(job.lib.dir, "INDEX.md"), "utf8");
		assert.match(index, /## script-delivery/);
		assert.match(index, /`t1\/`.*reused 1×, kept after probing 1×; revised 1×/);

		// Held-out ablation: with the frozen library vs an empty one.
		const [h] = sync(loadFolderTasks([task(root, "held", "Write a third script.\n")]));
		const before = JSON.stringify(sync(job.lib.stats("t1")));
		const abl = await go(ablateLibrary(job, [h], 2, job.lib, { held: sync(h.fingerprint()) }, () => {}));
		assert.equal(abl.rows[0].withLib.meanPct, 100);
		assert.equal(abl.rows[0].withoutLib.meanPct, 0);
		assert.ok(abl.rows[0].usedEntries.includes("t1") || abl.rows[0].usedEntries.includes("t2"));
		assert.equal(JSON.stringify(sync(job.lib.stats("t1"))), before, "the ablation never writes to the library");
		assert.ok(!sync(job.lib.entries()).includes("held"), "held-out tasks never enter the library");

		// Consolidation reads the evolved library; the evidence gate accepts the cited entry.
		const cons = await go(job.consolidate());
		assert.ok(cons.tree["skills/verify-run/SKILL.md"]);
		assert.equal(cons.fellBack, false);
	} finally {
		await close();
	}

	// Re-learning the same task: it never sees its own entry, and the entry keeps its history.
	const again = await newJob("job-a2", paths);
	try {
		const [t2again] = sync(loadFolderTasks([join(root, "t2")]));
		const usesBefore = sync(again.job.lib.stats("t1")).uses.length;
		const r = await go(again.job.trainTask(t2again));
		assert.ok(!r.used.some((u) => u.entry === "t2"), "own entry is never offered");
		assert.equal(sync(again.job.lib.stats("t1")).uses.length, usesBefore + 1);
		assert.ok(sync(again.job.lib.stats("t2")).revisions.some((x) => x.summary === "re-learned from the same task"));
	} finally {
		await again.close();
	}

	// A later /learn (new job, same state) can retire an entry the evidence supersedes.
	const second = await newJob("job-b", paths);
	try {
		const [t3] = sync(loadFolderTasks([task(root, "t3", "Write a script again. RETIRE\n")]));
		const s3 = await go(second.job.trainTask(t3));
		assert.ok(s3.retired.length >= 1);
		for (const e of s3.retired) assert.ok(!sync(second.job.lib.entries()).includes(e));
	} finally {
		await second.close();
	}
});

test("an editor whose context names grader material is refused before pi starts", async () => {
	const root = tmp();
	const d = task(root, "t-leak", "Write a script; compare with expected.json.\n");
	writeFileSync(join(d, "expected.json"), "{}");
	const { job, close } = await newJob("job-leak");
	try {
		const [t] = sync(loadFolderTasks([d]));
		assert.ok(t.hiddenMarkers.includes("expected.json"));
		await assert.rejects(
			go(job.trainTask(t)),
			(e: { _tag?: string; path?: string }) => e._tag === "LeakDetected" && /edits\/(inv1|dom1)\/ws\/context\//.test(e.path!),
		);
		const edits = join(job.dir, "tasks", "t-leak", "train", "edits");
		for (const label of ["inv1", "dom1"]) assert.ok(!existsSync(join(edits, label, "events1.jsonl")), `${label} never ran`);
		assert.ok(!existsSync(join(job.dir, "scratch", "tasks", "t-leak", "train", "edits", "inv1")), "the workspace is removed");
	} finally {
		await close();
	}
});

test("an overlay skill that clashes with a skill in the user's agent dir gets one validator message", async () => {
	const root = tmp();
	const agent = tmp();
	mkdirSync(join(agent, "skills", "verify-run"), { recursive: true });
	writeFileSync(join(agent, "skills", "verify-run", "SKILL.md"), "---\nname: verify-run\ndescription: the user's own\n---\nMine.\n");
	const { job, close } = await newJob("job-clash", { agentDir: agent, state: join(agent, "pi-autotune"), work: tmp() });
	try {
		const [t] = sync(loadFolderTasks([task(root, "t1", "Write a script. DISCOVER\n")]));
		await go(job.trainTask(t));
		const result = JSON.parse(readFileSync(join(job.dir, "tasks", "t1", "train", "edits", "inv1", "result.json"), "utf8"));
		assert.deepEqual(
			result.validator[0].filter((m: string) => m.includes("verify-run")),
			["skills/verify-run: the user's pi already has this, so the overlay cannot add it; choose another name"],
		);
	} finally {
		await close();
	}
});

test("a whole job: learns from a task, proposes an overlay, measures it on a held-out task, writes the report", async () => {
	const root = tmp();
	const agent = tmp();
	writeFileSync(join(agent, "settings.json"), "{}");
	const paths: Paths = { agentDir: agent, state: join(agent, "pi-autotune"), work: tmp() };
	const tasks = sync(loadFolderTasks([task(root, "t1", "Write a script. DISCOVER\n")]));
	const verifyTasks = sync(loadFolderTasks([task(root, "h1", "Write another script.\n")]));
	const stages: string[] = [];
	const started: string[] = [];
	const r = await go(
		runJob(
			{
				jobId: "job-whole",
				paths,
				config: { ...DEFAULTS, concurrency: { fake: 1 }, piCommand: [process.execPath, FAKE] },
				worker: "fake/worker",
				improver: "fake/improver",
				routes: [],
				tasks,
				verifyTasks,
				runs: 1,
				frozen: Object.fromEntries(verifyTasks.map((t) => [t.id, sync(t.fingerprint())])),
			},
			{ log: () => {}, stage: (s) => stages.push(s), task: (no, t) => started.push(`${no}:${t.id}`) },
		),
	);
	assert.deepEqual(started, ["1:t1"]);
	assert.deepEqual([...new Set(stages)], ["reference", "propose", "probe", "compose", "reflect", "merge", "verify"]);
	assert.deepEqual(r.owned, {});
	assert.ok(r.proposed["skills/verify-run/SKILL.md"], "the consolidated overlay carries the learned skill");
	assert.equal(readFileSync(r.reportPath, "utf8"), r.report);
	assert.match(r.report, /\*\*t1\*\*: harness changed; lesson saved to the library/);
	assert.match(r.report, /\+ add {4}skills\/verify-run\/SKILL\.md/);
	assert.match(r.report, /## Held-out check \(1 runs per arm[\s\S]*\| h1 \| 0% \(0\/1\) \| 100% \(1\/1\) \|/);
	assert.match(r.report, /## Does the library improve the improvement\?/);
	assert.ok(!existsSync(join(paths.work, "job-whole", "scratch")), "scratch folders are removed");
	const runs = readFileSync(join(paths.state, "ledger.jsonl"), "utf8")
		.split("\n")
		.filter((l) => l && JSON.parse(l).stage === "run").length;
	assert.ok(runs <= maxWorkerRuns(tasks.length, verifyTasks.length, 1).total, `${runs} runs, more than the estimate`);
});

/** Processes that carry `token` in their environment. */
function withToken(token: string): number[] {
	const out: number[] = [];
	for (const pid of readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
		try {
			if (readFileSync(`/proc/${pid}/environ`, "utf8").includes(`FAKE_PI_TOKEN=${token}`)) out.push(Number(pid));
		} catch {
			/* gone, or not ours */
		}
	}
	return out;
}

test("stopping a job in any stage kills its pi processes, removes its scratch folders and logs the stop", async () => {
	for (const stage of ["reference", "propose", "probe", "compose", "reflect", "merge", "verify"]) {
		const root = tmp();
		const agent = tmp();
		writeFileSync(join(agent, "settings.json"), "{}");
		const paths: Paths = { agentDir: agent, state: join(agent, "pi-autotune"), work: tmp() };
		const tasks = sync(loadFolderTasks([task(root, "t1", "Write a script. DISCOVER\n")]));
		const verifyTasks = sync(loadFolderTasks([task(root, "h1", "Write another script.\n")]));
		const hang = join(root, "hang");
		const token = `${stage}-${process.pid}-${Date.now()}`;
		process.env.FAKE_PI_HANG = hang;
		process.env.FAKE_PI_TOKEN = token;
		const fiber = Effect.runFork(
			runJob(
				{
					jobId: "job-stop",
					paths,
					config: { ...DEFAULTS, concurrency: { fake: 1 }, piCommand: [process.execPath, FAKE] },
					worker: "fake/worker",
					improver: "fake/improver",
					routes: [],
					tasks,
					verifyTasks,
					runs: 1,
					frozen: Object.fromEntries(verifyTasks.map((t) => [t.id, sync(t.fingerprint())])),
				},
				{ log: () => {}, stage: (s) => s === stage && writeFileSync(hang, ""), task: () => {} },
			).pipe(Effect.provide(AppLayer)),
		);
		try {
			const t0 = Date.now();
			while (withToken(token).length < 2) {
				assert.ok(Date.now() - t0 < 20_000, `${stage}: no hanging pi process appeared`);
				await new Promise((r) => setTimeout(r, 20));
			}
			await Effect.runPromise(Fiber.interrupt(fiber));
			const exit = await Effect.runPromise(Fiber.await(fiber));
			assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause), `${stage}: the job ends as interrupted`);
			assert.deepEqual(withToken(token), [], `${stage}: no pi process or child is left`);
			assert.ok(!existsSync(join(paths.work, "job-stop", "scratch")), `${stage}: scratch folders are removed`);
			const ledger = readFileSync(join(paths.state, "ledger.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			assert.equal(ledger.at(-1).stage, "job-error", `${stage}: the stop is logged`);
		} finally {
			for (const pid of withToken(token)) process.kill(pid, "SIGKILL");
			delete process.env.FAKE_PI_HANG;
			delete process.env.FAKE_PI_TOKEN;
		}
	}
});
