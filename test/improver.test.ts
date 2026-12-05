import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Effect, Semaphore } from "effect";
import * as Improver from "../src/improver.ts";
import { AppLayer } from "../src/runtime.ts";
import type { Tree } from "../src/tree.ts";
import { tempDirs } from "./tmp.ts";

const tmp = tempDirs("pi-autotune-imp-");

/** A stand-in for pi: it records each call, then acts on MODE:<mode> in its prompt. */
const FAKE = `
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const prompt = process.argv[process.argv.length - 1];
const mode = /MODE:(\\S+)/.exec(prompt)[1];
appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ argv: process.argv.slice(2), agentDir: process.env.PI_CODING_AGENT_DIR, cwd: process.cwd(), harness: existsSync("context/harness"), prompt }) + "\\n");
const write = (p, t) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, t); };
const retry = prompt.includes("REJECTED");
if (mode === "good" || (mode === "fix" && retry)) write("context/harness/a.md", "ok");
else if (mode === "fix" || mode === "bad") write("context/harness/a.md", "bad");
else if (mode === "reflect") write("EXPERIENCE.md", "lesson\\n");
const text = mode === "reflect" ? "written" : "<notes>\\n  first line\\n  second line  \\n</notes> trailing";
process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: prompt }] } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { input: 1, output: 1, cost: { total: 0.001 } }, content: [{ type: "text", text }] } }) + "\\n");
`;

function setup() {
	const root = tmp();
	const script = join(root, "fake-improver.mjs");
	writeFileSync(script, FAKE);
	const callsFile = join(root, "calls.jsonl");
	process.env.FAKE_CALLS = callsFile;
	const log: string[] = [];
	const ran: string[] = [];
	const agentDir = join(root, "real-agent");
	mkdirSync(agentDir);
	const jobDir = join(root, "job");
	const sessions = Improver.make({
		jobDir,
		agentDir,
		model: "fake/improver",
		timeoutSec: 60,
		piCommand: [process.execPath, script],
		route: () => () => Effect.void,
		slot: Semaphore.makeUnsafe(1),
		log: (l) => log.push(l),
		ran: (spec) => Effect.sync(() => void ran.push(spec.record)),
	});
	const calls = (): Array<{ argv: string[]; agentDir: string; cwd: string; harness: boolean; prompt: string }> =>
		existsSync(callsFile)
			? readFileSync(callsFile, "utf8")
					.trim()
					.split("\n")
					.map((l) => JSON.parse(l))
			: [];
	const run = (spec: Partial<Improver.Spec> & { record: string }) =>
		Effect.runPromise(
			sessions.run({ runId: spec.record, label: spec.record, prompt: "MODE:good", context: {}, markers: [], ...spec }).pipe(Effect.provide(AppLayer)),
		);
	return { jobDir, log, ran, calls, run };
}

const okCheck = (tree: Tree) => Effect.succeed(tree["a.md"] === "ok" ? [] : ["a.md is bad", "second"]);

test("improver session: edits the overlay in place, isolated flags, cached result, cleaned workspace", async () => {
	const s = setup();
	const notesSeen: string[] = [];
	const spec = {
		record: "s",
		harness: { "keep.md": "k" },
		check: (tree: Tree, notes: string) => {
			notesSeen.push(notes);
			return okCheck(tree);
		},
	};
	const o = await s.run(spec);
	assert.deepEqual(o, {
		tree: { "keep.md": "k", "a.md": "ok" },
		notes: "first line\n  second line",
		outputs: {},
		cost: 0.001,
		validator: [[]],
		fellBack: false,
	});
	assert.deepEqual(notesSeen, ["first line\n  second line"], "the check gets the notes inside <notes>, trimmed");
	const [c] = s.calls();
	for (const f of ["-na", "-nc", "--no-mcp", "-ne", "-ns", "-np"]) assert.ok(c.argv.includes(f), `pi runs with ${f}`);
	assert.equal(c.agentDir, join(s.jobDir, "scratch", "s", "agent"));
	assert.equal(c.cwd, join(s.jobDir, "scratch", "s", "ws"));
	assert.deepEqual(s.log, ["s: working", "s: done ($0.0010)"]);
	assert.ok(
		existsSync(join(s.jobDir, "s", "result.json")) && existsSync(join(s.jobDir, "s", "trajectory.md")) && existsSync(join(s.jobDir, "s", "events1.jsonl")),
	);
	assert.ok(!existsSync(join(s.jobDir, "scratch", "s")), "the workspace is removed");
	assert.deepEqual(await s.run(spec), o, "a second run returns the cached result");
	assert.equal(s.calls().length, 1, "without running pi again");
	assert.deepEqual(s.ran, ["s"], "ran is reported once");
	await s.run({ record: "empty", harness: {} });
	assert.ok(s.calls()[1].harness, "context/harness/ exists even for an empty starting overlay");
});

test("improver session: one retry with the validator's findings, then the starting overlay", async () => {
	const s = setup();
	const fixed = await s.run({ record: "f", prompt: "MODE:fix", harness: {}, check: okCheck });
	assert.deepEqual(fixed.validator, [["a.md is bad", "second"], []]);
	assert.deepEqual(fixed.tree, { "a.md": "ok" });
	assert.equal(fixed.cost, 0.002);
	assert.equal(fixed.fellBack, false);
	assert.ok(
		s
			.calls()[1]
			.prompt.startsWith("MODE:fix\n\n## Your previous edit was REJECTED by the validator\n- a.md is bad\n- second\nYour edits are still in context/harness/."),
		s.calls()[1].prompt,
	);
	assert.ok(readFileSync(join(s.jobDir, "f", "trajectory.md"), "utf8").includes("\n\n[RETRY]\n"));
	assert.ok(existsSync(join(s.jobDir, "f", "events2.jsonl")));
	assert.ok(s.log.includes("f: validator rejected 2 issue(s); one retry"));

	const bad = await s.run({ record: "b", prompt: "MODE:bad", harness: { "keep.md": "k" }, check: okCheck });
	assert.equal(bad.fellBack, true);
	assert.deepEqual(bad.tree, { "keep.md": "k" }, "the starting overlay is kept");
	assert.equal(bad.notes, "FALLBACK (validator: a.md is bad; second)\n\nfirst line\n  second line");
	assert.ok(s.log.includes("b: rejected twice; keeping its starting harness"));
});

test("improver session without an overlay: reads back the named outputs", async () => {
	const s = setup();
	const o = await s.run({ record: "r", prompt: "MODE:reflect", context: { "record/task.md": "t" }, outputs: ["EXPERIENCE.md", "missing.md"] });
	assert.deepEqual(o, { tree: {}, notes: "written", outputs: { "EXPERIENCE.md": "lesson\n" }, cost: 0.001, validator: [], fellBack: false });
	assert.equal(s.calls()[0].harness, false);
});

test("improver session: grader material anywhere in the workspace refuses the session before pi starts", async () => {
	const s = setup();
	const refused = async (spec: Partial<Improver.Spec> & { record: string }, file: string) => {
		await assert.rejects(s.run({ markers: ["secret.json", "café.txt"], ...spec }), (e: Improver.LeakDetected) => {
			assert.equal(e._tag, "LeakDetected");
			assert.equal(e.path, join(s.jobDir, "scratch", spec.record, "ws", file));
			assert.match(e.message, /^LEAK: grader material \["(secret\.json|café\.txt)"\] in model context: /);
			return true;
		});
		assert.ok(!existsSync(join(s.jobDir, "scratch", spec.record)), "the workspace is removed");
	};
	const fds = readdirSync("/proc/self/fd").length;
	await refused({ record: "ctx", context: { "task.md": "compare with secret.json" } }, "context/task.md");
	await refused(
		{ record: "src", source: (dst) => Effect.sync(() => (mkdirSync(dst, { recursive: true }), writeFileSync(join(dst, "x.txt"), "secret.json"))) },
		"context/source/x.txt",
	);
	await refused({ record: "har", harness: { "a.md": "see secret.json" } }, "context/harness/a.md");
	await refused({ record: "utf8", context: { "n.md": "see café.txt" } }, "context/n.md");
	const W = Improver.LEAK_WINDOW;
	await refused({ record: "big", context: { "big.txt": `${"a ".repeat(3_000_000)}secret.json` } }, "context/big.txt");
	await refused({ record: "straddle", context: { "w.txt": `${"a".repeat(W - 4)} secret.json ${"a".repeat(100)}` } }, "context/w.txt");
	await refused({ record: "edge", markers: ["secret.json", "q.z"], context: { "w.txt": `${"a".repeat(W - 2)} secret.json ` } }, "context/w.txt");
	await refused({ record: "at", context: { "w.txt": `${"a".repeat(W - 1)} secret.json` } }, "context/w.txt");
	await refused({ record: "second", context: { "w.txt": `${"a".repeat(W + 10)} secret.json` } }, "context/w.txt");
	assert.equal(s.calls().length, 0, "pi never ran");
	assert.ok(readdirSync("/proc/self/fd").length <= fds, "every file the check opened is closed");
	// Longer names and names after `.` are not the marker, also across a window boundary.
	const name = "secret.json";
	await s.run({
		record: "ok1",
		prompt: "MODE:reflect",
		markers: [name],
		context: { "w.txt": `${"a".repeat(W - name.length - 1)} ${name}5 ${"a".repeat(50)}` },
	});
	await s.run({ record: "ok2", prompt: "MODE:reflect", markers: [name], context: { "w.txt": `${"a".repeat(W - 1)}.${name}` } });
	// Edges of a window: the name ends past the window, starts one byte before it after a `.`, or starts past it.
	await s.run({ record: "ok3", prompt: "MODE:reflect", markers: [name, "zz.q"], context: { "w.txt": `${"a".repeat(W - 2)} ${name}5` } });
	await s.run({ record: "ok4", prompt: "MODE:reflect", markers: [name], context: { "w.txt": `${"a".repeat(W - 2)}.${name}` } });
	await s.run({ record: "ok5", prompt: "MODE:reflect", markers: [name], context: { "w.txt": `${"a".repeat(W)} ${name}5` } });
	assert.equal(s.calls().length, 5);
	assert.deepEqual(readdirSync(join(s.jobDir, "scratch")), [], "no workspace is left");
});
