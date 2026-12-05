import { readdirSync, readFileSync } from "node:fs";
import { Effect, Fiber, Option, Stream } from "effect";
import { ChildProcess } from "effect/process";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

export interface ProcResult {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

export interface ProcOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	/** Every stdout chunk, for callers that stream output to a file. */
	onStdout?: (chunk: Uint8Array) => void;
	/** Characters of stdout and stderr kept in the result (default 8 MiB each). */
	maxCapture?: number;
}

/**
 * Run a program without a shell. stdin is /dev/null (pi reads a non-TTY stdin as extra
 * prompt input and would wait forever on an inherited pipe). On timeout or interruption
 * the whole tree is killed: the process group, plus descendants that started their own
 * session (setsid) and so escaped the group. A spawn failure is reported as `code: null`
 * with the error in `stderr`, like a crash; a death by signal is `code: null` too.
 */
export const run = (cmd: string, args: string[], opts: ProcOptions = {}): Effect.Effect<ProcResult, never, ChildProcessSpawner> =>
	Effect.scoped(
		Effect.gen(function* () {
			const max = opts.maxCapture ?? 8 * 1024 * 1024;
			const handle = yield* ChildProcess.make(cmd, args, {
				cwd: opts.cwd,
				env: opts.env ?? process.env,
				extendEnv: false,
				stdin: "ignore",
				killSignal: "SIGKILL",
			});
			// Finalizers run in reverse order, so this runs before the spawner's own release:
			// the tree is collected before anything dies and no descendant escapes.
			yield* Effect.addFinalizer(() => Effect.sync(() => killTree(handle.pid)));
			const out = { text: "" };
			const err = { text: "" };
			const collect = (s: Stream.Stream<Uint8Array, unknown>, into: { text: string }, each?: (c: Uint8Array) => void) => {
				const dec = new TextDecoder();
				return Stream.runForEach(s, (c) =>
					Effect.sync(() => {
						each?.(c);
						if (into.text.length < max) into.text += dec.decode(c, { stream: true });
					}),
				).pipe(Effect.ignore, Effect.forkScoped);
			};
			const readers = [yield* collect(handle.stdout, out, opts.onStdout), yield* collect(handle.stderr, err)];
			const exit = handle.exitCode.pipe(
				Effect.map((c): number | null => c),
				Effect.orElseSucceed(() => null),
			);
			const code = opts.timeoutMs ? yield* Effect.timeoutOption(exit, opts.timeoutMs) : Option.some(yield* exit);
			if (Option.isNone(code)) yield* Effect.sync(() => killTree(handle.pid));
			// Never wait on a pipe some stray process still holds open.
			yield* Fiber.joinAll(readers).pipe(Effect.timeoutOption(3000));
			return { code: Option.getOrNull(code), stdout: out.text, stderr: err.text, timedOut: Option.isNone(code) };
		}),
	).pipe(Effect.catch((e) => Effect.succeed({ code: null, stdout: "", stderr: String(e), timedOut: false })));

function killTree(pid: number): void {
	for (const p of [...descendants(pid), pid]) {
		try {
			process.kill(p, "SIGKILL");
		} catch {
			/* already gone */
		}
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		/* already gone */
	}
}

/** All descendant pids of `root` (Linux /proc; elsewhere only the process group is used). */
function descendants(root: number): number[] {
	if (process.platform !== "linux") return [];
	const kids = new Map<number, number[]>();
	try {
		for (const d of readdirSync("/proc")) {
			if (!/^\d+$/.test(d)) continue;
			try {
				const stat = readFileSync(`/proc/${d}/stat`, "utf8");
				const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
				kids.set(ppid, [...(kids.get(ppid) ?? []), Number(d)]);
			} catch {
				/* exited meanwhile */
			}
		}
	} catch {
		return [];
	}
	const out: number[] = [];
	const stack = [root];
	while (stack.length) for (const k of kids.get(stack.pop()!) ?? []) (out.push(k), stack.push(k));
	return out;
}
