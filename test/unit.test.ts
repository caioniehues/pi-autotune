import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { Effect, Fiber, type Scope } from "effect";
import { applyOverlay, BEGIN, checkPiConfig, conflicts, END, routeModels, stripOwned } from "../src/agentdir.ts";
import { completeArgs, parseArgs } from "../src/args.ts";
import { renderProgress } from "../src/widget.ts";
import { rankModels, renderPicker } from "../src/picker.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { familiarModels, searchModels } from "../src/pick.ts";
import { checkConsolidateNotes } from "../src/engine.ts";
import { readRunMeta, type RunMeta, Runs } from "../src/runs.ts";
import { ConfigInvalid, DEFAULTS, loadConfig, type Paths } from "../src/config.ts";
import { leakHits, parseEvents } from "../src/events.ts";
import { install, undo } from "../src/install.ts";
import { DEPTH_ENV, piCommand, runPi } from "../src/pi.ts";
import { run } from "../src/proc.ts";
import * as Limiter from "../src/proxy.ts";
import { looksLocal } from "../src/proxy.ts";
import { AppLayer, type AppServices } from "../src/runtime.ts";
import { permTest, stratifiedPerm } from "../src/stats.ts";
import { checkScripts, distinctiveNames, validate } from "../src/surface.ts";
import { learnTask, loadFolderTasks, readSession, sessionPrompt } from "../src/tasks.ts";
import { captureStart, loadSnap, reconstructStart, snapDir } from "../src/snapshot.ts";
import { absolutizeLocalPaths } from "../src/agentdir.ts";
import { readTree, treeDiff } from "../src/tree.ts";
import { tempDirs } from "./tmp.ts";

const tmp = tempDirs("pi-autotune-test-");
/** Run an effect with the app's services; resources it opens close when it ends. */
const go = <A, E>(e: Effect.Effect<A, E, AppServices | Scope.Scope>) => Effect.runPromise(Effect.scoped(e).pipe(Effect.provide(AppLayer)));
const sync = <A, E>(e: Effect.Effect<A, E>): A => Effect.runSync(e);
const V = { forbidden: new Set<string>(), existingSkills: new Set<string>(), alwaysOnMax: 4000 };
const skill = (name: string, body = "Do the thing.") => `---\nname: ${name}\ndescription: when x\n---\n${body}\n`;

test("validator: a well-formed overlay passes", () => {
	const t = {
		"APPEND_SYSTEM.md": "Use the `audit-data` skill when auditing exports.",
		"skills/audit-data/SKILL.md": skill("audit-data", "Run `scripts/survey.py`."),
		"skills/audit-data/scripts/survey.py": "#!/usr/bin/env python3\nprint(1)\n",
	};
	assert.deepEqual(validate(t, V), []);
});

test("validator: structure, portability and generality errors", () => {
	const errs = validate(
		{
			"SYSTEM.md": "x",
			"APPEND_SYSTEM.md": "Run scripts/foo.py from /tmp/abc. See {name}.",
			"skills/a-b/SKILL.md": "no frontmatter",
			"skills/good/SKILL.md": skill("good", "Use references/missing.md and $PI_HARNESS. Edit billing_core.py."),
			"skills/orphan/x.txt": "x",
		},
		{ ...V, forbidden: new Set(["billing_core.py"]), existingSkills: new Set(["good"]) },
	);
	const has = (s: string) =>
		assert.ok(
			errs.some((e) => e.includes(s)),
			`expected an error containing: ${s}\n${errs.join("\n")}`,
		);
	has("off-surface path: SYSTEM.md");
	has("template braces");
	has("APPEND_SYSTEM.md references `scripts/foo.py`");
	has("absolute/temporary path `/tmp/abc.`");
	has("skills/a-b/SKILL.md: missing YAML frontmatter");
	has("skill `good` has no trigger line");
	has("collides with a skill");
	has("references `references/missing.md`");
	has("harness-only variable");
	has('names things from a task workspace ["billing_core.py"]');
	has("skills/orphan/x.txt: skill directory without SKILL.md");
});

test("validator: generality tripwire matches whole names only", () => {
	const f = { ...V, forbidden: new Set(["check.py"]) };
	assert.deepEqual(validate({ "APPEND_SYSTEM.md": "Run healthcheck.py before finishing." }, f), []);
	assert.equal(validate({ "APPEND_SYSTEM.md": "Run check.py before finishing." }, f).length, 1);
});

test("distinctive names keep identifiers, drop plain words", () => {
	assert.deepEqual([...distinctiveNames(["total", "checkout", "shipping_cost", "invoice.py", "parseRow", "README.md", "abc"])].sort(), [
		"invoice.py",
		"parseRow",
		"shipping_cost",
	]);
});

test("script check: shebang, interpreter and syntax", async () => {
	const errs = await go(
		checkScripts({
			"skills/s/SKILL.md": skill("s"),
			"skills/s/scripts/a.py": "print(1)\n",
			"skills/s/scripts/b.py": "#!/usr/bin/env python3\ndef (:\n",
			"skills/s/scripts/c.sh": "#!/bin/sh\necho ok\n",
			"skills/s/scripts/d.rb": "#!/usr/bin/env no-such-interpreter-xyz\nputs 1\n",
		}),
	);
	assert.equal(errs.length, 3, errs.join("\n"));
	assert.ok(errs[0].includes("a.py: needs a shebang"));
	assert.ok(errs[1].includes("b.py: syntax check failed"));
	assert.ok(errs[2].includes("not installed"));
});

test("leak tripwire: whole names on assembled text (healthcheck.py is not check.py)", () => {
	assert.deepEqual(leakHits("edited healthcheck.py", ["check.py"]), []);
	assert.deepEqual(leakHits("ran hidden/check.py", ["check.py", "hidden/check.py"]), ["check.py", "hidden/check.py"]);
});

test("event parser: trajectory, usage, skills and leaks from message_end only", () => {
	const ev = [
		{ type: "message_end", message: { role: "system", sections: { addendum: "RULES", skills: "<skill><name>audit-data</name></skill>" } } },
		{ type: "message_end", message: { role: "user", content: [{ type: "text", text: "do it" }] } },
		{ type: "message_update", delta: "check.py" },
		{
			type: "message_end",
			message: {
				role: "assistant",
				usage: { input: 100, cacheRead: 20, output: 7, cost: { total: 0.01 } },
				content: [
					{ type: "text", text: "Reading" },
					{ type: "toolCall", name: "read", arguments: { path: "/x/skills/audit-data/SKILL.md" } },
					{ type: "toolCall", name: "edit", arguments: { path: "src/a.py" } },
				],
			},
		},
		{ type: "message_end", message: { role: "toolResult", toolName: "read", isError: true, content: [{ type: "text", text: "nope" }] } },
		{ type: "message_end", message: { role: "assistant", usage: { input: 5, output: 3, cost: { total: 0.02 } }, content: [{ type: "text", text: "Done." }] } },
	];
	const s = parseEvents(ev.map((e) => JSON.stringify(e)).join("\n"));
	assert.equal(s.final, "Done.");
	assert.equal(s.firstInputTokens, 120);
	assert.equal(s.outputTokens, 10);
	assert.ok(Math.abs(s.cost - 0.03) < 1e-9);
	assert.deepEqual(s.tools, { read: 1, edit: 1 });
	assert.equal(s.toolErrors, 1);
	assert.equal(s.skillReads, 1);
	assert.deepEqual(s.system.skills, ["audit-data"]);
	assert.equal(s.system.addendum, "RULES");
	assert.deepEqual(s.touchedPaths.sort(), ["/x/skills/audit-data/SKILL.md", "src/a.py"]);
	assert.ok(!s.trajectory.includes("check.py"), "streaming deltas are not part of the trajectory");
});

test("config.json: defaults for missing keys; an invalid file is an error that names it", () => {
	const agent = tmp();
	const p: Paths = { agentDir: agent, state: join(agent, "pi-autotune"), work: tmp() };
	assert.deepEqual(sync(loadConfig(p)), DEFAULTS);
	mkdirSync(p.state, { recursive: true });
	writeFileSync(join(p.state, "config.json"), JSON.stringify({ improver: "a/b", concurrency: { vllm: 2 } }));
	assert.deepEqual(sync(loadConfig(p)), { ...DEFAULTS, improver: "a/b", concurrency: { vllm: 2 } });
	for (const bad of ["{not json", JSON.stringify({ concurrency: { vllm: 0 } }), JSON.stringify({ workerTimeoutSec: "soon" })]) {
		writeFileSync(join(p.state, "config.json"), bad);
		assert.throws(
			() => sync(loadConfig(p)),
			(e: unknown) => e instanceof ConfigInvalid && e.message.includes(join(p.state, "config.json")),
			bad,
		);
	}
});

test("decoding skips what does not decode: bad JSONL lines, odd content blocks, bad edit items, unreadable run records", () => {
	const ev = [
		"not json",
		JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ nope: 1 }, { type: "text", text: "kept" }], usage: { input: "many" } } }),
	].join("\n");
	const s = parseEvents(ev);
	assert.equal(s.final, "kept", "the valid block of a message survives an invalid one");
	assert.equal(s.firstInputTokens, 0, "unreadable usage counts as none");
	const d = tmp();
	const f = sessionFile(d, "/x/proj", "2026-01-01T00:00:00.000Z", [
		user("first request"),
		asst("vllm", "q", [{ type: "toolCall", name: "edit", arguments: { path: "a.py", edits: [{ oldText: "x" }, { oldText: "y", newText: "z" }] } }]),
	]);
	writeFileSync(f, `${readFileSync(f, "utf8")}\n{broken line`);
	const r = sync(readSession(f));
	assert.deepEqual(r.prompts, ["first request"]);
	assert.deepEqual(r.edits, [{ path: "a.py", edits: [{ oldText: "y", newText: "z" }] }]);
	const m = join(d, "meta.json");
	writeFileSync(m, JSON.stringify({ label: "ref1" }));
	assert.equal(sync(readRunMeta(m)), null, "an incomplete run record counts as not run");
});

test("tree diff", () => {
	const d = treeDiff({ "a.md": "1\n2\n3\n" }, { "a.md": "1\nX\n3\n", "b.md": "new\n" });
	assert.ok(d.includes("--- a/a.md\n+++ b/a.md\n@@ -1,3 +1,3 @@\n 1\n-2\n+X\n 3"), d);
	assert.ok(d.includes("--- /dev/null\n+++ b/b.md\n@@ -0,0 +1,1 @@\n+new"), d);
	assert.equal(treeDiff({ x: "same" }, { x: "same" }), "");
});

test("permutation tests", () => {
	assert.equal(permTest([1, 1, 1], [1, 1, 1]), 1);
	assert.ok(permTest([0, 0, 0, 0, 0, 0], [1, 1, 1, 1, 1, 1]) < 0.01);
	assert.ok(
		stratifiedPerm([
			[
				[0, 0, 0, 0],
				[1, 1, 1, 1],
			],
			[
				[0.5, 0.5, 0.5],
				[1, 1, 1],
			],
		]) < 0.05,
	);
	assert.equal(permTest([0.2, 0.9], [0.2, 0.9]), permTest([0.2, 0.9], [0.2, 0.9]), "seeded: reproducible");
});

test("overlay apply/strip round trip keeps the user's own APPEND_SYSTEM.md text", () => {
	const d = tmp();
	writeFileSync(join(d, "APPEND_SYSTEM.md"), "My own rule.\n");
	const ov = { "APPEND_SYSTEM.md": "Use the `x-y` skill when z.", "skills/x-y/SKILL.md": skill("x-y") };
	sync(applyOverlay(d, ov));
	const text = readFileSync(join(d, "APPEND_SYSTEM.md"), "utf8");
	assert.ok(text.startsWith("My own rule.\n\n" + BEGIN) && text.includes(END));
	assert.throws(() => sync(applyOverlay(d, { "skills/x-y/SKILL.md": "dup" })), /overwrite/);
	sync(stripOwned(d, ov));
	assert.equal(readFileSync(join(d, "APPEND_SYSTEM.md"), "utf8"), "My own rule.\n");
	assert.ok(!existsSync(join(d, "skills", "x-y")));
});

test("overlay conflicts: files and skill folders the overlay did not install", () => {
	const d = tmp();
	mkdirSync(join(d, "extensions"));
	writeFileSync(join(d, "extensions", "mine.ts"), "export default () => {};\n");
	mkdirSync(join(d, "skills", "mine"), { recursive: true });
	writeFileSync(join(d, "skills", "mine", "notes.md"), "x");
	writeFileSync(join(d, "APPEND_SYSTEM.md"), "Mine.\n");
	const ov = { "APPEND_SYSTEM.md": "rule", "extensions/mine.ts": "e", "skills/mine/SKILL.md": "s", "skills/new/SKILL.md": "n" };
	assert.deepEqual(sync(conflicts(d, ov, {})), ["extensions/mine.ts", "skills/mine"], "a skill folder conflicts as a whole, APPEND_SYSTEM.md never");
	assert.deepEqual(sync(conflicts(d, ov, { "extensions/mine.ts": "old", "skills/mine/SKILL.md": "old" })), [], "what the old overlay installed is replaced");
	assert.throws(() => sync(applyOverlay(d, ov)), { message: "overlay would overwrite existing files: extensions/mine.ts, skills/mine" });
	sync(applyOverlay(d, { "APPEND_SYSTEM.md": " \n" }));
	assert.equal(readFileSync(join(d, "APPEND_SYSTEM.md"), "utf8"), "Mine.\n", "a blank block is not added");
	sync(applyOverlay(d, { "APPEND_SYSTEM.md": "\n rule \n\n" }));
	assert.equal(readFileSync(join(d, "APPEND_SYSTEM.md"), "utf8"), `Mine.\n\n${BEGIN}\nrule\n${END}\n`);
	const blank = tmp();
	writeFileSync(join(blank, "APPEND_SYSTEM.md"), "\n");
	sync(applyOverlay(blank, { "APPEND_SYSTEM.md": "rule" }));
	assert.equal(readFileSync(join(blank, "APPEND_SYSTEM.md"), "utf8"), `${BEGIN}\nrule\n${END}\n`, "a blank file gets only the block");
	const none = tmp();
	mkdirSync(join(none, "extensions", "skills", "z"), { recursive: true });
	writeFileSync(join(none, "extensions", "skills", "z", "a.ts"), "x");
	assert.deepEqual(sync(conflicts(none, { "extensions/skills/z/a.ts": "y" }, {})), ["extensions/skills/z/a.ts"], "only a top-level skills/ folder is a skill");
	sync(applyOverlay(none, { "APPEND_SYSTEM.md": "rule" }));
	assert.equal(readFileSync(join(none, "APPEND_SYSTEM.md"), "utf8"), `${BEGIN}\nrule\n${END}\n`, "a missing file gets only the block");
});

test("install refuses an overlay that clashes with the user's files and changes nothing", () => {
	const agent = tmp();
	const p: Paths = { agentDir: agent, state: join(agent, "pi-autotune"), work: tmp() };
	writeFileSync(join(agent, "APPEND_SYSTEM.md"), "Mine.\n");
	sync(install(p, { "APPEND_SYSTEM.md": "Use the `one` skill when 1.", "skills/one/SKILL.md": skill("one") }, "j1"));
	mkdirSync(join(agent, "extensions"));
	writeFileSync(join(agent, "extensions", "guard.ts"), "// the user's own\n");
	writeFileSync(join(agent, "extensions", "audit.ts"), "// the user's own\n");
	const before = {
		append: readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8"),
		installed: readFileSync(join(p.state, "installed.json"), "utf8"),
		backups: readdirSync(join(p.state, "backups")),
	};
	assert.throws(
		() =>
			sync(
				install(
					p,
					{ "APPEND_SYSTEM.md": "Two.", "skills/two/SKILL.md": skill("two"), "extensions/guard.ts": "// ours\n", "extensions/audit.ts": "// ours\n" },
					"j2",
				),
			),
		{
			message: "Not applied: your pi already has extensions/audit.ts, extensions/guard.ts, which /learn did not install. Nothing was changed.",
		},
	);
	assert.equal(readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8"), before.append);
	assert.equal(readFileSync(join(p.state, "installed.json"), "utf8"), before.installed);
	assert.deepEqual(readdirSync(join(p.state, "backups")), before.backups, "no backup was taken");
	assert.ok(existsSync(join(agent, "skills", "one", "SKILL.md")) && !existsSync(join(agent, "skills", "two")));
	assert.equal(readFileSync(join(agent, "extensions", "guard.ts"), "utf8"), "// the user's own\n");
});

test("install and undo: backup restores files; later user edits outside the block survive", () => {
	const agent = tmp();
	const p: Paths = { agentDir: agent, state: join(agent, "pi-autotune"), work: tmp() };
	writeFileSync(join(agent, "APPEND_SYSTEM.md"), "Mine.\n");
	const ov1 = { "APPEND_SYSTEM.md": "Use the `one` skill when 1.", "skills/one/SKILL.md": skill("one") };
	const ov2 = { "APPEND_SYSTEM.md": "Use the `two` skill when 2.", "skills/two/SKILL.md": skill("two") };
	sync(install(p, ov1, "j1"));
	sync(install(p, ov2, "j2")); // replaces ov1, does not stack
	let text = readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8");
	assert.ok(text.includes("`two`") && !text.includes("`one`"));
	assert.ok(!existsSync(join(agent, "skills", "one")) && existsSync(join(agent, "skills", "two", "SKILL.md")));
	writeFileSync(join(agent, "APPEND_SYSTEM.md"), text.replace("Mine.", "Mine, edited."));
	sync(undo(p)); // back to ov1
	text = readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8");
	assert.ok(text.includes("Mine, edited.") && text.includes("`one`") && !text.includes("`two`"), text);
	assert.ok(existsSync(join(agent, "skills", "one", "SKILL.md")) && !existsSync(join(agent, "skills", "two")));
	sync(undo(p)); // back to nothing
	assert.equal(readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8"), "Mine, edited.\n");
	assert.ok(!existsSync(join(agent, "skills", "one")));
	assert.ok(!existsSync(join(agent, "skills")), "folders the installs created are removed");
	assert.match(sync(undo(p)), /Nothing to undo/);
});

test("undo removes only the folders the install created", () => {
	const agent = tmp();
	const p: Paths = { agentDir: agent, state: join(agent, "pi-autotune"), work: tmp() };
	mkdirSync(join(agent, "skills"));
	sync(install(p, { "APPEND_SYSTEM.md": "Use the `one` skill when 1.", "skills/one/SKILL.md": skill("one") }, "j1"));
	sync(undo(p));
	assert.ok(!existsSync(join(agent, "skills", "one")), "the skill folder the install created is removed");
	assert.deepEqual(readdirSync(join(agent, "skills")), [], "the empty skills/ folder the user had stays");
});

test("undo of a backup that recorded no folders removes the empty folders on the touched paths", () => {
	const agent = tmp();
	const p: Paths = { agentDir: agent, state: join(agent, "pi-autotune"), work: tmp() };
	const inst = sync(install(p, { "APPEND_SYSTEM.md": "Use the `one` skill when 1.", "skills/one/SKILL.md": skill("one") }, "j1"));
	const manifest = join(inst.backup, "manifest.json");
	const { dirs: _, ...legacy } = JSON.parse(readFileSync(manifest, "utf8"));
	writeFileSync(manifest, JSON.stringify(legacy));
	sync(undo(p));
	assert.ok(!existsSync(join(agent, "skills")), "skills/one and the empty skills/ are removed");
});

test("limiter caps in-flight requests per provider and records queue time", async () => {
	let inflight = 0;
	let peak = 0;
	const up = http.createServer((req, res) => {
		inflight++;
		peak = Math.max(peak, inflight);
		req.resume();
		setTimeout(() => {
			inflight--;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ path: req.url, auth: req.headers.authorization }));
		}, 80);
	});
	await new Promise<void>((r) => up.listen(0, "127.0.0.1", r));
	const upstream = `http://127.0.0.1:${(up.address() as AddressInfo).port}/v1`;
	try {
		await go(
			Effect.gen(function* () {
				const lim = yield* Limiter.make((p) => (p === "local" ? 1 : 3));
				const base = lim.baseUrlFor("run-1", "local", upstream);
				const bodies = yield* Effect.promise(() =>
					Promise.all(
						[1, 2, 3, 4].map(() =>
							fetch(`${base}/chat/completions?x=1`, { method: "POST", headers: { authorization: "Bearer k" }, body: "{}" }).then((r) => r.json()),
						),
					),
				);
				assert.equal(peak, 1, "local provider: one request at a time");
				assert.deepEqual(bodies[0], { path: "/v1/chat/completions?x=1", auth: "Bearer k" });
				const st = lim.stats("run-1");
				assert.equal(st.requests, 4);
				assert.ok(st.queueMs >= 150, `queued ${st.queueMs}ms`);
				peak = 0;
				const b2 = lim.baseUrlFor("run-2", "cloud", upstream);
				yield* Effect.promise(() => Promise.all([1, 2, 3, 4, 5, 6].map(() => fetch(`${b2}/x`, { method: "POST", body: "{}" }).then((r) => r.text()))));
				assert.equal(peak, 3);
			}),
		);
	} finally {
		up.close();
	}
});

test("limiter holds the slot until the response body ends, passes bytes unchanged, and reports upstream errors", async () => {
	let inflight = 0;
	let peak = 0;
	const gz = gzipSync(Buffer.from("streamed tokens ".repeat(40)));
	const up = http.createServer((req, res) => {
		inflight++;
		peak = Math.max(peak, inflight);
		req.resume();
		// Headers at once, the rest of the body later, as a streaming model response does.
		res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
		res.write(gz.subarray(0, 10));
		setTimeout(() => {
			inflight--;
			res.end(gz.subarray(10));
		}, 80);
	});
	await new Promise<void>((r) => up.listen(0, "127.0.0.1", r));
	const upstream = `http://127.0.0.1:${(up.address() as AddressInfo).port}/v1`;
	const raw = (url: string) =>
		new Promise<{ status?: number; encoding?: string; body: Buffer }>((ok, fail) => {
			const req = http.request(url, { method: "POST" }, (res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => ok({ status: res.statusCode, encoding: res.headers["content-encoding"], body: Buffer.concat(chunks) }));
			});
			req.on("error", fail);
			req.end("{}");
		});
	try {
		await go(
			Effect.gen(function* () {
				const lim = yield* Limiter.make(() => 1);
				const got = yield* Effect.promise(() => Promise.all([1, 2, 3].map(() => raw(`${lim.baseUrlFor("r", "local", upstream)}/chat`))));
				assert.equal(peak, 1, "the slot is held while the body streams");
				for (const g of got) {
					assert.equal(g.encoding, "gzip");
					assert.ok(g.body.equals(gz), "compressed bytes pass through unchanged");
				}
				const bad = yield* Effect.promise(() => raw(`${lim.baseUrlFor("r", "x", "http://127.0.0.1:1/v1")}/y`));
				assert.equal(bad.status, 502);
				assert.match(bad.body.toString(), /upstream error/);
			}),
		);
	} finally {
		up.close();
	}
});

test("looksLocal", () => {
	for (const u of ["http://localhost:8000/v1", "http://192.168.1.5:8000", "http://10.0.0.2/v1", "http://100.100.1.1:8000", "http://gpu-box:8000"])
		assert.ok(looksLocal(u), u);
	for (const u of ["https://openrouter.ai/api/v1", "https://api.deepseek.com"]) assert.ok(!looksLocal(u), u);
});

test("routeModels points every provider at the limiter, adds built-ins", async () => {
	const d = tmp();
	writeFileSync(
		join(d, "models.json"),
		JSON.stringify({ providers: { vllm: { baseUrl: "http://10.0.0.2:8000/v1", api: "openai-completions", models: [{ id: "q" }] } } }),
	);
	await go(
		Effect.gen(function* () {
			const lim = yield* Limiter.make(() => 1);
			yield* routeModels(d, "r1", lim, [{ provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" }]);
		}),
	);
	const cfg = JSON.parse(readFileSync(join(d, "models.json"), "utf8"));
	assert.match(cfg.providers.vllm.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/r\/r1\/vllm\//);
	assert.equal(cfg.providers.vllm.api, "openai-completions");
	assert.match(cfg.providers.openrouter.baseUrl, /\/r\/r1\/openrouter\//);
});

test("args", () => {
	assert.deepEqual(parseArgs(""), { folders: [] });
	assert.deepEqual(parseArgs("undo"), { sub: "undo", folders: [] });
	assert.deepEqual(parseArgs("model"), { sub: "model", folders: [] });
	assert.deepEqual(parseArgs('./a "b c" --verify ./held --runs 3'), { folders: ["./a", "b c"], verify: "./held", runs: 3 });
	assert.throws(() => parseArgs("--bogus"));
});

test("a grader line that is JSON but not a score counts as an exit-code grader", async () => {
	const t = join(tmp(), "t");
	mkdirSync(join(t, "workspace"), { recursive: true });
	writeFileSync(join(t, "task.md"), "Fix it.\n");
	writeFileSync(join(t, "check"), '#!/bin/sh\necho \'{"passed": "2", "total": 3}\'\n', { mode: 0o755 });
	const [task] = sync(loadFolderTasks([t]));
	const score = await go(task.check!(join(t, "workspace")));
	assert.deepEqual([score?.passed, score?.total], [1, 1]);
});

test("piCommand: node+script for upstream pi, the executable for compiled builds", () => {
	assert.deepEqual(piCommand(["pi"]), ["pi"]);
	const c = piCommand();
	assert.equal(c[0], process.execPath);
});

test("folder tasks: hidden markers, grader by JSON line or exit code", async () => {
	const root = tmp();
	const mk = (name: string, check: string) => {
		const t = join(root, name);
		mkdirSync(join(t, "workspace"), { recursive: true });
		mkdirSync(join(t, "hidden"), { recursive: true });
		writeFileSync(join(t, "task.md"), "Fix it.\n");
		writeFileSync(join(t, "workspace", "app.py"), "def compute_total():\n    return 1\n");
		writeFileSync(join(t, "workspace", "healthcheck.py"), "x=1\n");
		writeFileSync(join(t, "hidden", "expected.json"), "{}");
		writeFileSync(join(t, "check"), check, { mode: 0o755 });
	};
	mk("t1", '#!/bin/sh\necho \'{"passed": 2, "total": 3}\'\n');
	mk("t2", "#!/bin/sh\nexit 1\n");
	const [t1, t2] = sync(loadFolderTasks([root]));
	assert.equal(t1.id, "t1");
	assert.ok(t1.hiddenMarkers.includes("hidden/expected.json") && t1.hiddenMarkers.includes("expected.json"));
	assert.ok(!t1.hiddenMarkers.includes("check"), "a bare word is not a marker");
	const ws = join(tmp(), "ws");
	await go(t1.prepareWorkspace(ws));
	writeFileSync(join(ws, "app.py"), "def compute_total():\n    return 2\n");
	assert.match(await go(t1.deliverable(ws)), /-    return 1\n\+    return 2/);
	assert.deepEqual((await go(t1.check!(ws)))!.passed, 2);
	assert.deepEqual(await go(t2.check!(ws)).then((s) => [s!.passed, s!.total]), [0, 1]);
	assert.deepEqual(sync(t1.names([])).sort(), ["app.py", "compute_total", "healthcheck.py"]);
	const fp = sync(t1.fingerprint());
	writeFileSync(join(root, "t1", "hidden", "expected.json"), "{1}");
	assert.notEqual(sync(sync(loadFolderTasks([join(root, "t1")]))[0].fingerprint()), fp, "fingerprint covers hidden files");
});

const sessionFile = (dir: string, cwd: string, started: string, msgs: object[]) => {
	const f = join(dir, "s.jsonl");
	writeFileSync(
		f,
		[
			JSON.stringify({ type: "session", version: 3, id: "01aa-test-session", timestamp: started, cwd }),
			...msgs.map((m) => JSON.stringify({ type: "message", message: m })),
		].join("\n"),
	);
	return f;
};
const user = (t: string) => ({ role: "user", content: [{ type: "text", text: t }] });
const asst = (provider: string, model: string, content: object[]) => ({ role: "assistant", provider, model, content });

test("readSession follows the active branch; edits from a branch left with /tree still count", () => {
	const d = tmp();
	const f = join(d, "s.jsonl");
	const line = (id: string, parentId: string | null, message: object) => JSON.stringify({ type: "message", id, parentId, message });
	writeFileSync(
		f,
		[
			JSON.stringify({ type: "session", version: 3, id: "01bb-branched", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/x/proj" }),
			line("u1", null, user("write a.py")),
			line("a1", "u1", asst("vllm", "q", [{ type: "toolCall", name: "write", arguments: { path: "a.py", content: "x" } }])),
			line("u2", "a1", user("try the abandoned idea")),
			line("a2", "u2", asst("other", "m", [{ type: "toolCall", name: "edit", arguments: { path: "a.py", edits: [{ oldText: "x", newText: "z" }] } }])),
			line("a3", "a2", asst("other", "m", [{ type: "text", text: "abandoned reply" }])),
			JSON.stringify({ type: "branch_summary", id: "b1", parentId: "a1", fromId: "a3", summary: "tried z" }),
			line("u3", "b1", user("the real follow-up")),
			line("a4", "u3", asst("vllm", "q", [{ type: "text", text: "done" }])),
		].join("\n"),
	);
	const r = sync(readSession(f));
	assert.deepEqual(r.prompts, ["write a.py", "the real follow-up"]);
	assert.equal(r.model, "vllm/q", "turns on the abandoned branch do not count");
	assert.ok(!r.trajectory.includes("abandoned") && r.trajectory.includes("the real follow-up"), r.trajectory);
	assert.deepEqual(r.writes, ["a.py"]);
	assert.deepEqual(
		r.edits,
		[{ path: "a.py", edits: [{ oldText: "x", newText: "z" }] }],
		"the abandoned edit changed the file, so the start state must undo it",
	);
	writeFileSync(f, "");
	assert.deepEqual(sync(readSession(f)).prompts, [], "an empty file has nothing to learn");
});

test("readSession: prompts in order, main model, edits and writes", () => {
	const d = tmp();
	const f = sessionFile(d, "/x/proj", "2026-01-01T00:00:00.000Z", [
		user("build a script that prints the transcript of a video"),
		asst("vllm", "q", [{ type: "toolCall", name: "write", arguments: { path: "a.py", content: "x" } }]),
		{ role: "toolResult", toolName: "write", content: [{ type: "text", text: "ok" }] },
		user("/model"),
		user("also save it to a txt file"),
		asst("vllm", "q", [{ type: "toolCall", name: "edit", arguments: { path: "a.py", edits: [{ oldText: "x", newText: "y" }] } }]),
		asst("openrouter", "d", [{ type: "text", text: "done" }]),
	]);
	const r = sync(readSession(f));
	assert.deepEqual(r.prompts, ["build a script that prints the transcript of a video", "also save it to a txt file"]);
	assert.equal(r.model, "vllm/q");
	assert.deepEqual(r.writes, ["a.py"]);
	assert.deepEqual(r.edits, [{ path: "a.py", edits: [{ oldText: "x", newText: "y" }] }]);
	assert.match(r.trajectory, /\[ACTION\] write/);
	assert.match(sessionPrompt(r.prompts), /^build a script[\s\S]*1\. also save it to a txt file[\s\S]*Do all of it\.$/);
});

test("captureStart (plain folder) and learnTask replay from it; heavy dirs skipped", async () => {
	const work = tmp();
	const cwd = tmp();
	writeFileSync(join(cwd, "main.py"), "print(1)\n");
	mkdirSync(join(cwd, ".venv", "lib"), { recursive: true });
	writeFileSync(join(cwd, ".venv", "lib", "big.py"), "x\n");
	const snap = await go(captureStart(work, "sid-1", cwd));
	assert.equal(snap?.kind, "dir");
	assert.ok(sync(loadSnap(work, "sid-1")));
	writeFileSync(join(cwd, "main.py"), "print(2)\n"); // the session changes things afterwards
	const f = sessionFile(tmp(), cwd, snap!.started, [user("make it print two please, and add tests")]);
	const t = learnTask(sync(readSession(f)), snap!, work);
	const ws = join(tmp(), "ws");
	const start = await go(t.prepareWorkspace(ws));
	assert.equal(readFileSync(join(start, "main.py"), "utf8"), "print(1)\n", "replay starts from the captured state");
	assert.ok(!existsSync(join(start, ".venv")));
	writeFileSync(join(start, "main.py"), "print(3)\n");
	assert.match(await go(t.deliverable(start)), /-print\(1\)\n\+print\(3\)/);
	assert.ok(t.original?.includes("make it print two"));
});

test("captureStart (git): commit + uncommitted change + untracked file", async () => {
	const repo = tmp();
	const g = (...a: string[]) => execFileSync("git", ["-C", repo, ...a]);
	g("init", "-q");
	g("config", "user.email", "t@example.com");
	g("config", "user.name", "t");
	writeFileSync(join(repo, "a.txt"), "v1\n");
	g("add", ".");
	g("commit", "-qm", "one");
	writeFileSync(join(repo, "a.txt"), "v1-dirty\n");
	writeFileSync(join(repo, "new.txt"), "untracked\n");
	const work = tmp();
	const snap = await go(captureStart(work, "sid-git", repo));
	assert.equal(snap?.kind, "git");
	writeFileSync(join(repo, "a.txt"), "later\n");
	const f = sessionFile(tmp(), repo, snap!.started, [user("please refactor the parser to handle quotes")]);
	const t = learnTask(sync(readSession(f)), snap!, work);
	const ws = join(tmp(), "ws");
	await go(t.prepareWorkspace(ws));
	assert.equal(readFileSync(join(ws, "a.txt"), "utf8"), "v1-dirty\n");
	assert.equal(readFileSync(join(ws, "new.txt"), "utf8"), "untracked\n");
	assert.equal(execFileSync("git", ["-C", ws, "remote"]).toString().trim(), "", "no remote to push to");
	writeFileSync(join(ws, "a.txt"), "v2\n");
	assert.match(await go(t.deliverable(ws)), /-v1\n\+v2/);
	const src = join(tmp(), "src");
	await go(t.sourceForEditors(src));
	assert.ok(!existsSync(join(src, ".git")));
});

test("reconstructStart: files born during the session are left out, the session's edits reversed", async () => {
	const cwd = tmp();
	writeFileSync(join(cwd, "old.py"), "a = 1\nb = 2\n");
	await new Promise((r) => setTimeout(r, 30));
	const started = new Date().toISOString();
	await new Promise((r) => setTimeout(r, 30));
	writeFileSync(join(cwd, "old.py"), "a = 10\nb = 2\n"); // the session edited it
	writeFileSync(join(cwd, "made.py"), "new\n"); // the session created it
	const work = tmp();
	const snap = await go(
		reconstructStart(work, {
			id: "sid-r",
			cwd,
			started,
			edits: [{ path: "old.py", edits: [{ oldText: "a = 1\n", newText: "a = 10\n" }] }],
			writes: ["made.py"],
		}),
	);
	const files = sync(readTree(join(snapDir(work, "sid-r"), "files")));
	assert.deepEqual(files, { "old.py": "a = 1\nb = 2\n" });
	assert.equal(snap.reconstructed, true);
	await assert.rejects(go(reconstructStart(tmp(), { id: "sid-h", cwd: homedir(), started, edits: [], writes: [] })), /home directory/);
});

test("absolutizeLocalPaths makes relative package paths absolute against the real config", () => {
	const d = tmp();
	writeFileSync(join(d, "settings.json"), JSON.stringify({ packages: ["npm:x", "../../pi2/pkg", { source: "./local" }] }));
	sync(absolutizeLocalPaths(d, "/home/u/.pi/agent"));
	assert.deepEqual(JSON.parse(readFileSync(join(d, "settings.json"), "utf8")).packages, ["npm:x", "/home/u/pi2/pkg", { source: "/home/u/.pi/agent/local" }]);
});

test("consolidator evidence gate rejects uncited or hedged components (real notes from the e2e run)", () => {
	const real = `kept -> APPEND_SYSTEM.md behavior-preserving block -> t3-discount Lesson 1: ref1 closed "verified" from reading code.
merged -> inventory consumers/producers into one short always-on block -> t3-discount Components and Lesson 2.
kept -> skills/parameter-semantics-change -> t3-discount Lesson 2 and Lesson 3.
retained -> skill §1 contract and §5 sibling check -> marked in t3-discount as plausible but without rollout contrast; kept because zero cost.
dropped -> nothing from existing overlay -> context/harness/ was empty.`;
	const errs = checkConsolidateNotes(real, ["t3-discount"]);
	assert.equal(errs.length, 1, errs.join("\n"));
	assert.match(errs[0], /unknown decision `retained`/);
	const hedged = checkConsolidateNotes("kept -> skill X -> t3-discount, plausible but untested", ["t3-discount"]);
	assert.match(hedged.join(), /described as "plausible"/);
	assert.match(checkConsolidateNotes("kept -> skill X -> seems useful", ["t3-discount"]).join(), /cites no library entry/);
	assert.deepEqual(
		checkConsolidateNotes(
			real
				.split("\n")
				.filter((l) => !l.startsWith("retained"))
				.join("\n"),
			["t3-discount"],
		),
		[],
	);
	assert.equal(checkConsolidateNotes("no decisions here", ["t3-discount"]).length, 1);
});

test("model picker: the user's own models first, typed search for the rest", () => {
	const agent = tmp();
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "gateway", defaultModel: "acme/fast-model-1017" }));
	mkdirSync(join(agent, "sessions", "--p--"), { recursive: true });
	const a = (provider: string, model: string) => JSON.stringify({ type: "message", message: { role: "assistant", provider, model, content: [] } });
	writeFileSync(join(agent, "sessions", "--p--", "s.jsonl"), [a("vllm", "q"), a("vllm", "q"), a("anthropic", "x")].join("\n"));
	assert.deepEqual(sync(familiarModels(agent, ["openai/gpt"])), ["gateway/acme/fast-model-1017", "openai/gpt", "vllm/q", "anthropic/x"]);
	const all = ["gateway/acme/fast-model", "gateway/acme/fast-model-1017", "gateway/acme/pro-model", "openai/gpt-5"];
	assert.deepEqual(searchModels(all, "acme fast"), all.slice(0, 2));
	assert.deepEqual(searchModels(all, "fast 1017"), [all[1]]);
	assert.deepEqual(searchModels(all, "gateway/acme/fast-model"), [all[0]], "an exact name wins");
	assert.deepEqual(searchModels(all, ""), []);
});

test("progress widget: readable, fits the width, compact when narrow, no internal labels", () => {
	const steps = ["reference", "propose", "probe", "compose", "check", "reflect", "merge"];
	const p = {
		task: "my-project",
		taskNo: 1,
		tasks: 1,
		steps,
		stage: "probe",
		detail: "testing 2 candidates (1/2)",
		started: 0,
		stageStarted: 100_000,
		state: "running" as const,
	};
	const wide = renderProgress(p, 120, 2, 161_000);
	assert.equal(wide.length, 3);
	assert.match(wide[0], /^⠹ learning  my-project   ▰▰▰▱▱▱▱ +2:41$/);
	assert.equal(wide[1], "  ✔ reference ─ ✔ propose ─ ⠹ probe ┄ ○ compose ┄ ○ check ┄ ○ reflect ┄ ○ merge");
	assert.equal(wide[2], "  testing 2 candidates (1/2) · this step 1:01");
	const narrow = renderProgress(p, 50, 0, 161_000);
	assert.equal(narrow[1], "  step 3/7 ▸ probe");
	for (const w of [20, 50, 80, 120]) for (const l of renderProgress(p, w, 0, 0)) assert.ok(visibleWidth(l) <= w, `${w}: ${l}`);
	for (const l of wide) assert.ok(!/\[|probe_|ref1|_inv|_dom/.test(l), l);
	const done = renderProgress({ ...p, state: "waiting", stage: "merge", detail: "ready: read the report above and answer below" }, 120, 0, 161_000);
	assert.match(done[0], /^✔ learned  my-project/);
	assert.ok(!done.join("").includes("this step"));
});

test("timeout kills the whole tree, even a child that escaped with setsid and holds the pipe", async () => {
	const t0 = Date.now();
	// An unusual duration, so no unrelated `sleep` on the machine matches the check below.
	const r = await go(run("sh", ["-c", "setsid sleep 4242 & sleep 4242"], { timeoutMs: 500 }));
	assert.ok(r.timedOut);
	assert.ok(Date.now() - t0 < 6000, `took ${Date.now() - t0}ms`);
	const left = execFileSync("sh", ["-c", "pgrep -f '^sleep 4242$' || true"]).toString().trim();
	assert.equal(left, "", "no sleep left running");
});

test("interrupting a run (/learn stop) kills the whole tree at once", async () => {
	const fiber = Effect.runFork(run("sh", ["-c", "setsid sleep 4243 & sleep 4243"]).pipe(Effect.provide(AppLayer)));
	await new Promise((r) => setTimeout(r, 300));
	const t0 = Date.now();
	await Effect.runPromise(Fiber.interrupt(fiber));
	assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0}ms`);
	const left = execFileSync("sh", ["-c", "pgrep -f '^sleep 4243$' || true"]).toString().trim();
	assert.equal(left, "", "no sleep left running");
});

test("searchable model picker: yours first, every word anywhere, exact and closer first", () => {
	const all = ["gw/acme/fast-model", "gw/acme/fast-model-1017", "gw/acme/fast-model-1017:batch", "gw/acme/pro-model", "local/q-27b", "gw/other/fast-thing"];
	assert.deepEqual(rankModels("", all, ["local/q-27b"], "gw/acme/fast-model-1017").slice(0, 3), [
		"gw/acme/fast-model-1017",
		"local/q-27b",
		"gw/acme/fast-model",
	]);
	assert.deepEqual(rankModels("acme fast", all, []), ["gw/acme/fast-model", "gw/acme/fast-model-1017", "gw/acme/fast-model-1017:batch"]);
	assert.deepEqual(rankModels("FAST 1017", all, []), ["gw/acme/fast-model-1017", "gw/acme/fast-model-1017:batch"]);
	assert.equal(rankModels("fast-model-1017", all, [])[0], "gw/acme/fast-model-1017", "exact id first");
	assert.deepEqual(rankModels("nothing", all, []), []);
	const lines = renderPicker("Pick", { query: "fast", selected: 1 }, rankModels("fast", all, ["local/q-27b"]), all.length, new Set(["gw/acme/fast-model"]), 80);
	assert.match(lines[1], /^  search: fast▏ +4 of 6$/);
	assert.equal(lines[3], "→ gw/acme/fast-model-1017");
	for (const l of lines) assert.ok(visibleWidth(l) <= 80);
	assert.match(renderPicker("Pick", { query: "zz", selected: 0 }, [], 6, new Set(), 80).join("\n"), /no model matches/);
});

test("run records: an arm leaves out unfinished runs and does not count ungraded ones as zero", () => {
	const runs = new Runs(tmp());
	const meta = (label: string, secs: number): RunMeta => ({
		label,
		task: "t",
		model: "m",
		rc: 0,
		secs,
		queueSecs: 1,
		requests: 1,
		cost: 0,
		toolCalls: 1,
		toolErrors: 0,
		tools: {},
		firstInputTokens: 100,
		outputTokens: 1,
		modelErrors: [],
		system: { sections: [], addendum: "Check your work.", skills: [], chars: 0 },
		skillReads: 0,
		skillScriptRuns: 0,
		touched: [],
		leaks: [],
		final: "",
	});
	const files = { trajectory: "t", deliverable: "d", harness: {} };
	sync(runs.save(meta("a_1", 11), files, { passed: 1, total: 1 }));
	sync(runs.save(meta("a_2", 21), files, null));
	sync(runs.save(meta("a_3", 31), files, { passed: 1, total: 2 }));
	const [row, fractions] = sync(runs.arm("t", "a", 4, { "APPEND_SYSTEM.md": "Check your work.\n" }));
	assert.deepEqual(fractions, [1, 0.5]);
	assert.equal(row.n, 3, "run a_4 never finished");
	assert.equal(row.graded, 2);
	assert.equal(row.meanPct, 75);
	assert.equal(row.perfect, 1);
	assert.deepEqual(row.runs, ["1/1", "ungraded", "1/2"]);
	assert.equal(row.medianSecs, 20, "queue time is not run time");
	assert.equal(row.overlayLoaded, 3);
	assert.deepEqual(sync(runs.view("t", "a_1")), { trajectory: "t", deliverable: "d" });
});

test("runPi refuses to nest deeper than a real chain, so a pi command that starts itself stops", async () => {
	const d = tmp();
	const probe = (n: string) => ({
		agentDir: d,
		cwd: d,
		prompt: "x",
		model: "a/b",
		eventsPath: join(d, `${n}.jsonl`),
		timeoutSec: 30,
		command: [process.execPath, join(d, "record-depth.mjs"), join(d, n)],
	});
	writeFileSync(join(d, "record-depth.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], process.env.${DEPTH_ENV});\n`);
	await go(runPi(probe("first")));
	assert.equal(readFileSync(join(d, "first"), "utf8"), "1", "a child runs one level deeper");
	process.env[DEPTH_ENV] = "4";
	try {
		await assert.rejects(go(runPi(probe("deep"))), /runPi is nested 4 deep/);
		assert.ok(!existsSync(join(d, "deep")), "nothing was started");
	} finally {
		delete process.env[DEPTH_ENV];
	}
});

test("tests make temp folders only through test/tmp.ts, which removes them", () => {
	const dir = import.meta.dirname;
	// The character classes keep this test from matching its own source.
	const direct = /\bmkdte[m]p(Sync)?\(|\btmpdi[r]\(\)/;
	const offenders = readdirSync(dir).filter((f) => /\.(ts|mjs)$/.test(f) && f !== "tmp.ts" && direct.test(readFileSync(join(dir, f), "utf8")));
	assert.deepEqual(offenders, [], "use tempDirs() from test/tmp.ts: folders made directly in the temp dir are never removed");
});

test("source files parse JSON only through parseJson in util.ts, so every file is decoded with Schema", () => {
	const dir = join(import.meta.dirname, "..", "src");
	const offenders = readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "util.ts" && readFileSync(join(dir, f), "utf8").includes("JSON.parse("));
	assert.deepEqual(offenders, [], "parse with parseJson() from util.ts and decode the result with a Schema");
});

test("checkPiConfig refuses a models.json or settings.json that does not decode, and names the file", async () => {
	const d = tmp();
	await go(checkPiConfig(d));
	writeFileSync(join(d, "settings.json"), JSON.stringify({ packages: ["./x"] }));
	writeFileSync(join(d, "models.json"), JSON.stringify({ providers: { vllm: { baseUrl: "http://h/v1", api: "openai-completions" } } }));
	await go(checkPiConfig(d));
	writeFileSync(join(d, "models.json"), JSON.stringify({ providers: { vllm: { baseUrl: 8000 } } }));
	await assert.rejects(
		go(checkPiConfig(d)),
		(e: { _tag?: string; message?: string }) => e._tag === "PiConfigInvalid" && e.message!.startsWith(join(d, "models.json")),
	);
	writeFileSync(join(d, "models.json"), "{}");
	writeFileSync(join(d, "settings.json"), "{not json");
	await assert.rejects(
		go(checkPiConfig(d)),
		(e: { _tag?: string; message?: string }) => e._tag === "PiConfigInvalid" && e.message!.startsWith(join(d, "settings.json")),
	);
});

test("/learn completions: none for a word typed in full, so Enter sends the line", () => {
	assert.deepEqual(completeArgs(""), ["undo", "stop", "model", "help", "--verify"]);
	assert.deepEqual(completeArgs("un"), ["undo"]);
	for (const w of ["undo", "stop", "model", "help", "--verify"]) assert.deepEqual(completeArgs(w), [], w);
});
