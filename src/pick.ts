import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Effect, Option, Schema } from "effect";
import { type FsError, fsTry, parseJson, readJsonAsSync } from "./util.ts";

/** A session line written by an assistant turn, with the model that wrote it. */
const AssistantLine = Schema.Struct({ message: Schema.Struct({ role: Schema.Literal("assistant"), provider: Schema.String, model: Schema.String }) });
const decodeAssistantLine = Schema.decodeUnknownOption(AssistantLine);

/** The part of the user's settings.json that names their default model. */
const DefaultModel = Schema.Struct({ defaultProvider: Schema.optionalKey(Schema.String), defaultModel: Schema.optionalKey(Schema.String) });

/**
 * The models this user actually uses, best first: their default model, their scoped
 * models, then the models that answered most in their recent sessions.
 */
export const familiarModels = (agentDir: string, scoped: string[], recentFiles = 30): Effect.Effect<string[], FsError> =>
	fsTry(() => familiarModelsSync(agentDir, scoped, recentFiles));

function familiarModelsSync(agentDir: string, scoped: string[], recentFiles: number): string[] {
	const out: string[] = [];
	const add = (m: string | undefined) => {
		if (m && !out.includes(m)) out.push(m);
	};
	const s = readJsonAsSync(DefaultModel, join(agentDir, "settings.json"), {});
	if (s.defaultProvider && s.defaultModel) add(`${s.defaultProvider}/${s.defaultModel}`);
	for (const m of scoped) add(m);
	const counts = new Map<string, number>();
	const root = join(agentDir, "sessions");
	if (existsSync(root)) {
		const files: Array<{ f: string; t: number }> = [];
		for (const d of readdirSync(root)) {
			const dd = join(root, d);
			if (!statSync(dd).isDirectory()) continue;
			for (const f of readdirSync(dd)) if (f.endsWith(".jsonl")) files.push({ f: join(dd, f), t: statSync(join(dd, f)).mtimeMs });
		}
		for (const { f } of files.sort((a, b) => b.t - a.t).slice(0, recentFiles)) {
			for (const line of readFileSync(f, "utf8").split("\n")) {
				if (!line.includes('"assistant"')) continue;
				const a = decodeAssistantLine(parseJson(line)); // a partial last line does not decode
				if (Option.isNone(a)) continue;
				const { provider, model } = a.value.message;
				if (provider && model) counts.set(`${provider}/${model}`, (counts.get(`${provider}/${model}`) ?? 0) + 1);
			}
		}
	}
	for (const [m] of [...counts].sort((a, b) => b[1] - a[1])) add(m);
	return out;
}

/** Models whose "provider/id" contains every word of the query (case-insensitive). */
export function searchModels(available: string[], query: string): string[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (!words.length) return [];
	const hits = available.filter((m) => words.every((w) => m.toLowerCase().includes(w)));
	const exact = hits.find((m) => m.toLowerCase() === query.trim().toLowerCase());
	return exact ? [exact] : hits;
}
