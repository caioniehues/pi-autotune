import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { Cause, Effect, Exit, Fiber, ManagedRuntime } from "effect";
import { type Args, completeArgs, parseArgs, USAGE } from "./args.ts";
import { type Config, loadConfig, paths, saveConfig } from "./config.ts";
import { maxTaskRuns, STAGES } from "./engine.ts";
import { install, undo } from "./install.ts";
import { countChanges, errorMessage, type JobSpec, maxWorkerRuns, runJob } from "./job.ts";
import { familiarModels, searchModels } from "./pick.ts";
import { type PickerState, rankModels, renderPicker } from "./picker.ts";
import { CHILD_ENV } from "./pi.ts";
import { looksLocal } from "./proxy.ts";
import { AppLayer, type AppServices } from "./runtime.ts";
import { captureStart, loadSnap, reconstructStart } from "./snapshot.ts";
import { learnTask, loadFolderTasks, readSession, type Task } from "./tasks.ts";
import { treesEqual } from "./tree.ts";
import { stamp } from "./util.ts";
import { clock, type Progress, renderProgress } from "./widget.ts";

export default function (pi: ExtensionAPI) {
	// Inside the pi processes /learn starts (probes, editors) this extension does nothing.
	if (process.env[CHILD_ENV]) return;

	let ui: ExtensionContext | undefined; // the newest context; old ones go stale on session switch
	let running: { job: string; fiber: Fiber.Fiber<void, unknown> } | undefined;
	// Started on first use: child processes, the limiter's HTTP client.
	let rt: ManagedRuntime.ManagedRuntime<AppServices, never> | undefined;
	const runtime = () => (rt ??= ManagedRuntime.make(AppLayer));
	let snapping: Promise<unknown> | undefined;
	const log: string[] = [];
	const prog: Progress = { task: "", taskNo: 0, tasks: 0, steps: [], stage: "", detail: "", started: 0, stageStarted: 0, state: "running" };
	let ticker: ReturnType<typeof setInterval> | undefined;

	pi.on("session_start", (_e, ctx) => {
		ui = ctx;
		if (running) mountWidget();
		// Remember how the folder looked before this session touched it, so /learn can
		// replay the work from the same starting point.
		const sm = ctx.sessionManager;
		const fresh = !sm.getEntries().some((e) => e.type === "message");
		const id = sm.getSessionId();
		if (fresh && id && sm.getSessionFile()) {
			snapping = runtime()
				.runPromise(captureStart(paths(getAgentDir()).work, id, ctx.cwd))
				.catch(() => undefined);
		}
	});
	pi.on("session_shutdown", async (e) => {
		// Quitting: stop the job's pi processes too, then release the runtime.
		if (e.reason !== "quit") return;
		if (running) await Effect.runPromise(Fiber.interrupt(running.fiber));
		await rt?.dispose();
		rt = undefined;
	});
	pi.on("before_agent_start", async () => {
		// The first request must not change files before the starting state is saved.
		if (snapping) await Promise.race([snapping, new Promise((r) => setTimeout(r, 30_000))]);
		snapping = undefined;
	});

	/**
	 * In the terminal UI the widget is a live component: it reads `prog` on every frame and
	 * animates itself (spinner, shimmering bar) only while a job runs. Other modes get the
	 * same lines as plain text.
	 */
	const mountWidget = () => {
		try {
			if (!ui) return;
			if (ui.mode === "tui") {
				ui.ui.setWidget("learn", (tui, theme) => {
					let frame = 0;
					const paint = (c: string, t: string) => {
						try {
							return theme.fg(c as never, t);
						} catch {
							return t;
						}
					};
					const timer = setInterval(() => {
						frame++;
						if (prog.state === "running" || frame % 12 === 0) tui.requestRender();
					}, 80);
					timer.unref?.();
					return {
						render: (width: number) => renderProgress(prog, width, frame, Date.now(), paint),
						invalidate() {},
						dispose() {
							clearInterval(timer);
						},
					};
				});
			} else ui.ui.setWidget("learn", renderProgress(prog, 100, 0, Date.now()));
		} catch {
			/* stale context during a session switch */
		}
	};
	const unmountWidget = () => {
		try {
			ui?.ui.setWidget("learn", undefined);
			ui?.ui.setStatus("learn", undefined);
		} catch {
			/* stale */
		}
	};
	/** Footer status (once a second) and, outside the TUI, the text widget. */
	const show = () => {
		try {
			if (!running) return;
			ui?.ui.setStatus("learn", `learn ${clock(Date.now() - prog.started)} · /learn stop`);
			if (ui && ui.mode !== "tui") ui.ui.setWidget("learn", renderProgress(prog, 100, 0, Date.now()));
		} catch {
			/* stale */
		}
	};
	const say = (msg: string, level: "info" | "warning" | "error" = "info") => {
		try {
			ui?.ui.notify(msg, level);
		} catch {
			/* stale */
		}
	};

	pi.registerCommand("learn", {
		description: "Learn from this session in the background and propose a better pi harness (asks before applying)",
		getArgumentCompletions: (prefix) => {
			const items = completeArgs(prefix);
			return items.length ? items.map((v) => ({ value: v, label: v })) : null;
		},
		handler: async (raw, ctx) => {
			ui = ctx;
			if (!ctx.hasUI) {
				console.error("/learn needs the interactive UI");
				return;
			}
			let args: Args;
			try {
				args = parseArgs(raw);
			} catch (e) {
				ctx.ui.notify(String((e as Error).message), "error");
				return;
			}
			const p = paths(getAgentDir());
			if (args.sub === "help") return void ctx.ui.notify(USAGE, "info");
			if (args.sub === "stop") {
				if (!running) return void ctx.ui.notify("Nothing is running.", "info");
				Effect.runFork(Fiber.interrupt(running.fiber));
				return void ctx.ui.notify("Stopping…", "info");
			}
			if (args.sub === "undo") {
				if (running) return void ctx.ui.notify('Learning is still running. Stop it first with "/learn stop".', "info");
				const ok = await ctx.ui.confirm("Undo the last applied change?", "Your pi files are restored from the backup taken before it was applied.");
				if (!ok) return;
				try {
					ctx.ui.notify(`${await Effect.runPromise(undo(p))} Run /reload to load it.`, "info");
				} catch (e) {
					ctx.ui.notify(`Undo failed: ${errorMessage(e)}`, "error");
				}
				return;
			}
			let config: Config;
			try {
				config = await Effect.runPromise(loadConfig(p)); // a broken config.json is reported before anything starts
			} catch (e) {
				return void ctx.ui.notify(`${errorMessage(e)}\nFix or delete it, then run /learn again.`, "error");
			}
			if (args.sub === "model") {
				const sessionModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "?";
				const improvedNow = config.worker ?? `session model (${sessionModel})`;
				const IMPROVED = `Improved: ${improvedNow}`;
				const role = await ctx.ui.select("Change which model?", [IMPROVED, `Improver: ${config.improver ?? "not set"}`]);
				if (!role) return;
				const later = running ? " (from the next run)" : "";
				if (role === IMPROVED) {
					const pick = await pickModel(ctx, p.agentDir, "Model to improve", config.worker ?? AUTO, true);
					if (!pick) return;
					if (pick === AUTO) delete config.worker;
					else config.worker = pick;
					await Effect.runPromise(saveConfig(p, config));
					return void ctx.ui.notify(`Improved model: ${pick === AUTO ? "session model (whichever model the session used)" : pick}${later}.`, "info");
				}
				const pick = await pickModel(ctx, p.agentDir, "Improver model", config.improver);
				if (!pick) return;
				config.improver = pick;
				await Effect.runPromise(saveConfig(p, config));
				return void ctx.ui.notify(`Improver: ${pick}${later}.`, "info");
			}
			if (running) return void ctx.ui.notify('Already learning in the background.\nTo cancel: "/learn stop"', "info");

			// ---------------------------------------------------------------- what to learn from
			let tasks: Task[];
			let notes: string[] = [];
			let sessionModel: string | null = null;
			try {
				if (args.folders.length) tasks = await Effect.runPromise(loadFolderTasks(args.folders));
				else {
					const file = ctx.sessionManager.getSessionFile();
					if (!file) return void ctx.ui.notify("This session isn't saved (--no-session), so there is nothing to learn from.", "warning");
					const rec = await Effect.runPromise(readSession(file));
					if (!rec.prompts.length) return void ctx.ui.notify("Nothing to learn yet: give pi a task first, then /learn.", "info");
					const snap = (await Effect.runPromise(loadSnap(p.work, rec.id))) ?? (await runtime().runPromise(reconstructStart(p.work, rec)));
					notes = [...snap.notes];
					sessionModel = rec.model;
					tasks = [learnTask(rec, snap, p.work)];
				}
			} catch (e) {
				return void ctx.ui.notify(`Can't learn from this session: ${errorMessage(e)}`, "warning");
			}
			let verifyTasks: Task[] = [];
			let frozen: Record<string, string> = {};
			if (args.verify) {
				try {
					verifyTasks = await Effect.runPromise(loadFolderTasks([args.verify]));
				} catch (e) {
					return void ctx.ui.notify(errorMessage(e), "error");
				}
				const noCheck = verifyTasks.filter((t) => !t.check).map((t) => t.id);
				if (noCheck.length) return void ctx.ui.notify(`--verify tasks need a check: ${noCheck.join(", ")}`, "error");
				const [trainFps, verifyFps] = await Effect.runPromise(
					Effect.all([Effect.forEach(tasks, (t) => t.fingerprint()), Effect.forEach(verifyTasks, (t) => t.fingerprint())]),
				);
				const clash = verifyTasks.filter((_, i) => trainFps.includes(verifyFps[i])).map((t) => t.id);
				if (clash.length) return void ctx.ui.notify(`--verify tasks must be held out from training: ${clash.join(", ")}`, "error");
				frozen = Object.fromEntries(verifyTasks.map((t, i) => [t.id, verifyFps[i]]));
			}

			// ---------------------------------------------------------------- one-time setup
			const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
			const worker = config.worker ?? sessionModel ?? current;
			if (!worker) return void ctx.ui.notify("No model selected. Pick one with /model first.", "error");
			if (!config.improver) {
				const pick = await pickModel(ctx, p.agentDir, `Improver model (studies the runs of ${worker})`);
				if (!pick) return;
				config.improver = pick;
			}
			const improver = config.improver;
			const routes: Array<{ provider: string; baseUrl: string }> = [];
			for (const m of [worker, improver]) {
				const [prov, ...rest] = m.split("/");
				const model = ctx.modelRegistry.find(prov, rest.join("/"));
				if (!model) return void ctx.ui.notify(`Model ${m} is not available. Check /model, or edit ${join(p.state, "config.json")}.`, "error");
				if (model.baseUrl && !routes.some((r) => r.provider === prov)) routes.push({ provider: prov, baseUrl: model.baseUrl });
				// Never assume a server can take parallel requests: local ones get 1. Cloud APIs
				// get 4. Both are shown when /learn starts and can be changed in the config.
				if (config.concurrency[prov] === undefined) config.concurrency[prov] = !model.baseUrl || looksLocal(model.baseUrl) ? 1 : 4;
			}
			await Effect.runPromise(saveConfig(p, config));

			// ---------------------------------------------------------------- go (background)
			const runs = args.runs ?? config.verifyRuns;
			const max = maxWorkerRuns(tasks.length, verifyTasks.length, runs);
			const perTask = maxTaskRuns(true);
			const jobId = `job-${stamp()}`;
			log.length = 0;
			ctx.ui.notify(
				[
					verifyTasks.length
						? `Learning in the background: up to ${max.total} runs of ${worker} (${max.learn} to learn, ${max.total - max.learn} to verify), studied by ${improver}.`
						: `Learning in the background: up to ${max.total} runs of ${worker} (${perTask.reference} replay of your task, up to ${perTask.probes} candidate fixes, ${perTask.check} check of the merged fix)${tasks.length > 1 ? ` per task × ${tasks.length}` : ""}, studied by ${improver}.`,
					`Requests at once: ${Object.entries(config.concurrency)
						.map(([k, v]) => `${k} ${v}`)
						.join(", ")} (change in ${join(p.state, "config.json")}).`,
					"Keep working. Nothing in your pi changes until you say yes at the end.",
					'To cancel: "/learn stop"',
					...notes.map((n) => `Note: ${n}`),
				].join("\n"),
				"info",
			);
			const fiber = runtime().runFork(
				learn({ jobId, paths: p, config, worker, improver, routes, tasks, verifyTasks, runs, frozen }).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							running = undefined;
							unmountWidget();
						}),
					),
				),
			);
			running = { job: jobId, fiber };
		},
	});

	/** One job, shown in the UI. Interrupting it (/learn stop) kills its runs and leaves the user's pi untouched. */
	function learn(o: JobSpec) {
		Object.assign(prog, {
			task: "",
			taskNo: 0,
			tasks: o.tasks.length,
			steps: STAGES.filter((st) => st !== "verify" || o.verifyTasks.length > 0),
			stage: "",
			detail: "",
			started: Date.now(),
			stageStarted: Date.now(),
			state: "running",
		});
		mountWidget();
		ticker = setInterval(() => show(), 1000);
		ticker.unref?.();
		show();
		return Effect.gen(function* () {
			const { report, reportPath, owned, proposed } = yield* runJob(o, {
				log: (line) => {
					log.push(`  ${line}`);
					show();
				},
				stage: (s, detail) => {
					if (s !== prog.stage) prog.stageStarted = Date.now();
					prog.stage = s;
					prog.detail = detail;
					show();
				},
				task: (no, t) => {
					Object.assign(prog, { task: t.id.replace(/-[0-9a-f]{8}$/i, ""), taskNo: no });
					show();
				},
			});
			pi.sendMessage({ customType: "pi-autotune-report", content: report, display: true, details: { reportPath } });
			if (treesEqual(proposed, owned)) {
				say("/learn finished: no change is supported by the evidence, so there is nothing to apply.");
				return;
			}
			prog.state = "waiting";
			prog.detail = "ready: read the report above and answer below";
			show();
			const yes = yield* Effect.promise(async () =>
				ui?.ui.confirm(
					"Apply these changes to your pi?",
					// Two short lines: a long body pushes the Yes/No choices off-screen.
					`${countChanges(owned, proposed)}. The diff and the evidence are in the report above.\nA backup is kept: "/learn undo" restores it.`,
				),
			);
			if (!yes) return say("Not applied. The proposal stays in the report.");
			yield* install(o.paths, proposed, o.jobId).pipe(
				Effect.match({
					onSuccess: () => say("Applied. Run /reload (or start a new session) to load it. /learn undo reverts."),
					onFailure: (e) => say(e.message, "error"),
				}),
			);
		}).pipe(
			Effect.onExit((exit) =>
				Effect.sync(() => {
					if (ticker) clearInterval(ticker);
					ticker = undefined;
					if (Exit.isSuccess(exit)) return;
					if (Cause.hasInterruptsOnly(exit.cause)) say("/learn stopped. Nothing in your pi was changed.");
					else say(`/learn failed: ${errorMessage(Cause.squash(exit.cause))}`, "error");
				}),
			),
		);
	}
}

/** Not a model id (it has a space): "improve whichever model the session used". */
const AUTO = "session model";

/**
 * One searchable list: your models first, type to filter (every word, anywhere in the name).
 * `withAuto` puts "session model" (whichever model the session used) on top. Outside the terminal UI it falls
 * back to a short list plus a typed search.
 */
async function pickModel(ctx: ExtensionContext, agentDir: string, heading: string, current?: string, withAuto = false): Promise<string | undefined> {
	const available = ctx.modelRegistry.getAvailable().map((m) => `${m.provider}/${m.id}`);
	const scoped = ctx.scopedModels.map((s) => `${s.model.provider}/${s.model.id}`);
	const all = withAuto ? [AUTO, ...available] : available;
	const familiar = [...(withAuto ? [AUTO] : []), ...(await Effect.runPromise(familiarModels(agentDir, scoped))).filter((m) => available.includes(m))];
	const title = current ? `${heading} (now: ${current})` : heading;
	if (ctx.mode === "tui") {
		const mineSet = new Set(familiar.filter((m) => m !== AUTO));
		return ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) => {
			const st: PickerState = { query: "", selected: 0 };
			let matches = rankModels("", all, familiar, current);
			const paint = (c: string, t: string) => {
				try {
					return theme.fg(c as never, t);
				} catch {
					return t;
				}
			};
			const refilter = () => {
				matches = rankModels(st.query, all, familiar, current);
				st.selected = 0;
			};
			return {
				render: (width: number) => renderPicker(title, st, matches, all.length, mineSet, width, paint),
				invalidate() {},
				handleInput(data: string) {
					if (keybindings.matches(data, "tui.select.up")) st.selected = matches.length ? (st.selected - 1 + matches.length) % matches.length : 0;
					else if (keybindings.matches(data, "tui.select.down")) st.selected = matches.length ? (st.selected + 1) % matches.length : 0;
					else if (keybindings.matches(data, "tui.select.confirm")) {
						if (matches[st.selected]) done(matches[st.selected]);
						return;
					} else if (keybindings.matches(data, "tui.select.cancel")) {
						done(undefined);
						return;
					} else if (data === "\x7f" || data === "\b") {
						st.query = st.query.slice(0, -1);
						refilter();
					} else if (data === "\x15") {
						st.query = ""; // ctrl+u clears the search
						refilter();
					} else if (/^[\x20-\x7e\u00a0-\uffff]+$/.test(data)) {
						st.query += data; // typed or pasted text
						refilter();
					} else return;
					tui.requestRender();
				},
			};
		});
	}
	const TYPE = "Type a model name…";
	const short = [...(current && all.includes(current) ? [current] : []), ...familiar.filter((m) => m !== current)].slice(0, 8);
	if (short.length) {
		const choice = await ctx.ui.select(title, [...short, TYPE]);
		if (choice !== TYPE) return choice;
	}
	for (let attempt = 0; attempt < 5; attempt++) {
		const q = await ctx.ui.input(`${title}: model name, or part of it`, "provider/model");
		if (q === undefined) return undefined;
		const hits = searchModels(all, q);
		if (hits.length === 1) return hits[0];
		if (hits.length > 1) return ctx.ui.select(`Models matching "${q}":`, hits);
		ctx.ui.notify(`No model matches "${q}".`, "info");
	}
	return undefined;
}
