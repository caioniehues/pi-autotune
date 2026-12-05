import { createWriteStream } from "node:fs";
import { basename } from "node:path";
import { Effect } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { parseEvents, type RunStats } from "./events.ts";
import { run } from "./proc.ts";
import { type FsError, readText, writeText } from "./util.ts";

/**
 * How to start pi again from inside pi. Upstream pi runs as `node .../cli.js`; compiled
 * builds are a single executable. `override` is a configured command, e.g. ["pi"].
 */
export function piCommand(override?: readonly string[]): string[] {
	if (override?.length) return [...override];
	const exe = process.execPath;
	const script = process.argv[1];
	if (/^(node|bun|deno)(\.exe)?$/i.test(basename(exe)) && script && !script.startsWith("/$bunfs")) return [exe, script];
	return [exe];
}

export const CHILD_ENV = "AUTOTUNE_CHILD";

/**
 * How many runPi processes this one is nested in. A real chain is at most 3 deep (the user's pi,
 * a run in a /learn job, a test inside it that calls runPi); deeper means a command that starts itself,
 * such as the default piCommand from a script that is not pi.
 */
export const DEPTH_ENV = "AUTOTUNE_DEPTH";
const MAX_DEPTH = 4;

export interface PiRun {
	agentDir: string;
	cwd: string;
	prompt: string;
	model: string; // provider/model
	eventsPath: string;
	timeoutSec: number;
	flags?: string[];
	command?: readonly string[];
}

export interface PiResult extends RunStats {
	rc: number | "timeout" | null;
	secs: number;
	stderrTail: string;
}

/** One pi process in JSON mode. Interrupting it kills the whole process tree. */
export const runPi = (r: PiRun): Effect.Effect<PiResult, FsError, ChildProcessSpawner> =>
	Effect.gen(function* () {
		const depth = Number(process.env[DEPTH_ENV] ?? 0);
		if (depth >= MAX_DEPTH)
			return yield* Effect.die(
				new Error(`runPi is nested ${depth} deep: the pi command (${piCommand(r.command).join(" ")}) probably starts itself; set config.piCommand`),
			);
		const env: NodeJS.ProcessEnv = {};
		for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("PI_")) env[k] = v;
		env.PI_CODING_AGENT_DIR = r.agentDir;
		env.PI_SKIP_VERSION_CHECK = "1";
		env[CHILD_ENV] = "1"; // pi-autotune stays inert inside the pi processes it starts
		env[DEPTH_ENV] = String(depth + 1);
		const [cmd, ...pre] = piCommand(r.command);
		const slash = r.model.indexOf("/");
		const args = [
			...pre,
			"--mode",
			"json",
			"--no-session",
			...(r.flags ?? []),
			"--provider",
			r.model.slice(0, slash),
			"--model",
			r.model.slice(slash + 1),
			"--",
			r.prompt,
		];
		const t0 = Date.now();
		const p = yield* Effect.acquireUseRelease(
			Effect.sync(() => createWriteStream(r.eventsPath)),
			(out) => run(cmd, args, { cwd: r.cwd, env, timeoutMs: r.timeoutSec * 1000, onStdout: (c) => out.write(c), maxCapture: 1 }),
			(out) => Effect.callback<void>((resume) => void out.end(() => resume(Effect.void))),
		);
		const secs = Math.round((Date.now() - t0) / 100) / 10;
		yield* writeText(r.eventsPath.replace(/\.jsonl$/, ".stderr"), p.stderr);
		const stats = parseEvents(yield* readText(r.eventsPath));
		return { ...stats, rc: p.timedOut ? "timeout" : p.code, secs, stderrTail: p.stderr.slice(-2000) };
	});
