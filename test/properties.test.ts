import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Effect } from "effect";
import fc from "fast-check";
import { conflicts, stripOwned } from "../src/agentdir.ts";
import type { Paths } from "../src/config.ts";
import { install } from "../src/install.ts";
import { readSession } from "../src/tasks.ts";
import type { Tree } from "../src/tree.ts";
import { tempDirs } from "./tmp.ts";

const sync = <A, E>(e: Effect.Effect<A, E>): A => Effect.runSync(e);

const tmp = tempDirs("pi-autotune-prop-");

/** Run `fn` in a fresh folder that is removed afterwards. */
function inFolder<T>(root: string, fn: (dir: string) => T): T {
	const dir = join(root, String(Math.random()).slice(2));
	mkdirSync(dir, { recursive: true });
	try {
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const write = (dir: string, tree: Tree) => {
	for (const [rel, text] of Object.entries(tree)) {
		mkdirSync(dirname(join(dir, rel)), { recursive: true });
		writeFileSync(join(dir, rel), text);
	}
};

/** Every file under `dir` with its hash. */
function manifest(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (d: string) => {
		for (const n of readdirSync(d).sort()) {
			const p = join(d, n);
			if (statSync(p).isDirectory()) walk(p);
			else out[relative(dir, p)] = createHash("sha256").update(readFileSync(p)).digest("hex");
		}
	};
	walk(dir);
	return out;
}

const PATHS = [
	"APPEND_SYSTEM.md",
	"extensions/a.ts",
	"extensions/b.ts",
	"skills/s1/SKILL.md",
	"skills/s1/scripts/x.sh",
	"skills/s2/SKILL.md",
	"skills/s2/notes.md",
	"extensions/skills/z/a.ts",
];
const treeOf = (paths: string[], text: string): Tree => Object.fromEntries(paths.map((p) => [p, `${text} ${p}\n`]));
const skillOf = (rel: string) => /^skills\/([^/]+)\//.exec(rel)?.[1];

test("property: sync(conflicts()) names exactly what the overlay would overwrite after the owned overlay is removed", () => {
	const root = tmp();
	fc.assert(
		fc.property(fc.subarray(PATHS), fc.subarray(PATHS), fc.subarray(PATHS), (existing, owned, overlay) =>
			inFolder(root, (dir) => {
				write(dir, treeOf(existing, "theirs"));
				const ov = treeOf(overlay, "ours");
				const got = sync(conflicts(dir, ov, treeOf(owned, "old")));
				// Oracle: remove the owned overlay for real, then look at what is still there.
				sync(stripOwned(dir, treeOf(owned, "old")));
				const expected = new Set<string>();
				for (const rel of overlay) {
					if (rel === "APPEND_SYSTEM.md") continue;
					const skill = skillOf(rel);
					// A skill folder that is still there would get the overlay's files mixed into it.
					if (skill ? existsSync(join(dir, "skills", skill)) : existsSync(join(dir, rel))) expected.add(skill ? `skills/${skill}` : rel);
				}
				assert.deepEqual(got, [...expected].sort());
			}),
		),
		{ numRuns: 500 },
	);
});

test("property: install either applies the overlay or changes nothing", () => {
	const root = tmp();
	fc.assert(
		fc.property(fc.subarray(PATHS), fc.subarray(PATHS), fc.subarray(PATHS), (existing, first, second) =>
			inFolder(root, (agent) => {
				const p: Paths = { agentDir: agent, state: join(agent, "pi-autotune"), work: join(agent, "work") };
				write(agent, treeOf(existing, "theirs"));
				try {
					sync(install(p, treeOf(first, "first"), "j1"));
				} catch {
					/* the first overlay may clash too; then nothing was installed */
				}
				const before = manifest(agent);
				const next = treeOf(second, "second");
				let applied = true;
				try {
					sync(install(p, next, "j2"));
				} catch (e) {
					applied = false;
					assert.match((e as Error).message, /^Not applied: .*Nothing was changed\.$/);
					assert.deepEqual(manifest(agent), before, "a refused install changes no file");
				}
				if (applied) {
					for (const [rel, text] of Object.entries(next)) {
						const now = readFileSync(join(agent, rel), "utf8");
						if (rel === "APPEND_SYSTEM.md") assert.ok(now.includes(text.trim()));
						else assert.equal(now, text);
					}
					for (const rel of existing) {
						if (rel === "APPEND_SYSTEM.md") assert.ok(readFileSync(join(agent, rel), "utf8").startsWith("theirs"), "the user's own text stays");
						else assert.equal(readFileSync(join(agent, rel), "utf8"), `theirs ${rel}\n`, "the user's files stay");
					}
				}
			}),
		),
		{ numRuns: 300 },
	);
});

/** A session tree: entry i continues from entry parents[i] (-1 starts a new root). */
const sessionTree = fc
	.integer({ min: 1, max: 30 })
	.chain((n) =>
		fc.tuple(
			fc.tuple(...Array.from({ length: n }, (_, i) => fc.integer({ min: -1, max: i - 1 }))),
			fc.array(fc.constantFrom("user", "assistant", "command", "model_change"), { minLength: n, maxLength: n }),
		),
	);

test("property: readSession follows the same branch as pi's own SessionManager", () => {
	const root = tmp();
	fc.assert(
		fc.property(sessionTree, ([parents, kinds]) =>
			inFolder(root, (dir) => {
				const file = join(dir, "s.jsonl");
				const lines = [JSON.stringify({ type: "session", version: 3, id: "01cc-prop", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir })];
				parents.forEach((parent, i) => {
					const base = { id: `e${i}`, parentId: parent < 0 ? null : `e${parent}`, timestamp: "2026-01-01T00:00:01.000Z" };
					const k = kinds[i];
					if (k === "model_change") lines.push(JSON.stringify({ ...base, type: "model_change", provider: "p", modelId: "m" }));
					else
						lines.push(
							JSON.stringify({
								...base,
								type: "message",
								message:
									k === "assistant"
										? { role: "assistant", provider: `p${i % 3}`, model: "m", content: [{ type: "text", text: `a${i}` }] }
										: { role: "user", content: [{ type: "text", text: k === "command" ? `/cmd${i}` : `prompt ${i}` }] },
							}),
						);
				});
				writeFileSync(file, `${lines.join("\n")}\n`);
				const branch = SessionManager.open(file, dir).getBranch();
				const prompts = branch.flatMap((e) => {
					if (e.type !== "message" || e.message.role !== "user") return [];
					const c = e.message.content;
					const text = typeof c === "string" ? c : c.map((b) => (b.type === "text" ? b.text : "")).join("");
					return text.startsWith("/") ? [] : [text];
				});
				assert.deepEqual(sync(readSession(file)).prompts, prompts);
			}),
		),
		{ numRuns: 1000 },
	);
});
