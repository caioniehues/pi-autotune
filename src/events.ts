import { Option, Schema } from "effect";
import { decodeJsonLines, escapeRe, trunc } from "./util.ts";

export interface RunStats {
	trajectory: string;
	final: string;
	cost: number;
	toolCalls: number;
	toolErrors: number;
	tools: Record<string, number>;
	firstInputTokens: number | null;
	outputTokens: number;
	modelErrors: string[];
	system: { sections: string[]; addendum: string; skills: string[]; chars: number };
	skillReads: number;
	skillScriptRuns: number;
	/** Paths the agent touched through tools (read/edit/write), for the generality tripwire. */
	touchedPaths: string[];
}

const OBS_TRUNC = 10_000;

/** One content block of a pi message. Unknown block types decode too and are ignored. */
export const Block = Schema.Struct({
	type: Schema.String,
	text: Schema.optionalKey(Schema.String),
	thinking: Schema.optionalKey(Schema.String),
	name: Schema.optionalKey(Schema.String),
	arguments: Schema.optionalKey(Schema.Unknown),
});
export interface Block extends Schema.Schema.Type<typeof Block> {}

const Usage = Schema.Struct({
	input: Schema.optionalKey(Schema.Number),
	cacheRead: Schema.optionalKey(Schema.Number),
	output: Schema.optionalKey(Schema.Number),
	cost: Schema.optionalKey(Schema.Struct({ total: Schema.optionalKey(Schema.Number) })),
});

/**
 * A pi message as it appears in `--mode json` events and in session files. Content blocks
 * and usage are decoded one by one (`blocks`, `usage`), so one odd block does not drop the
 * whole message.
 */
export const Message = Schema.Struct({
	role: Schema.optionalKey(Schema.String),
	content: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.Unknown)])),
	/** System prompt sections; a later system message sets removed sections to null. */
	sections: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
	usage: Schema.optionalKey(Schema.Unknown),
	stopReason: Schema.optionalKey(Schema.String),
	errorMessage: Schema.optionalKey(Schema.String),
	isError: Schema.optionalKey(Schema.Boolean),
	toolName: Schema.optionalKey(Schema.String),
	provider: Schema.optionalKey(Schema.String),
	model: Schema.optionalKey(Schema.String),
});
export interface Message extends Schema.Schema.Type<typeof Message> {}

const decodeBlock = Schema.decodeUnknownOption(Block);
const decodeUsage = Schema.decodeUnknownOption(Usage);

/** The message's content as blocks: a plain string is one text block; invalid blocks are skipped. */
export function blocks(m: Message): Block[] {
	if (typeof m.content === "string") return [{ type: "text", text: m.content }];
	return (m.content ?? []).flatMap((b) => Option.toArray(decodeBlock(b)));
}

export const usage = (m: Message) => Option.getOrElse(decodeUsage(m.usage), () => ({}) as Schema.Schema.Type<typeof Usage>);

/** Only fully assembled messages: streaming deltas split words across chunks. */
const MessageEnd = Schema.Struct({ type: Schema.Literal("message_end"), message: Message });

/** pi `--mode json` JSONL -> [ACTION]/[OBSERVATION]/[ERROR] trajectory + measurements. */
export function parseEvents(jsonl: string): RunStats {
	const lines: string[] = [];
	const s: RunStats = {
		trajectory: "",
		final: "",
		cost: 0,
		toolCalls: 0,
		toolErrors: 0,
		tools: {},
		firstInputTokens: null,
		outputTokens: 0,
		modelErrors: [],
		system: { sections: [], addendum: "", skills: [], chars: 0 },
		skillReads: 0,
		skillScriptRuns: 0,
		touchedPaths: [],
	};
	const touched = new Set<string>();
	for (const { message: m } of decodeJsonLines(MessageEnd, jsonl)) {
		const content = blocks(m);
		if (m.role === "system") {
			const sec = m.sections ?? {};
			s.system = {
				sections: Object.keys(sec),
				addendum: sec.addendum ?? "",
				skills: [...(sec.skills ?? "").matchAll(/<name>(.*?)<\/name>/g)].map((x) => x[1]),
				chars: Object.values(sec).reduce((a, v) => a + String(v ?? "").length, 0),
			};
		} else if (m.role === "user") {
			lines.push(`[TASK]\n${content.map((c) => c.text ?? "").join("")}`);
		} else if (m.role === "assistant") {
			const u = usage(m);
			s.cost += u.cost?.total ?? 0;
			s.outputTokens += u.output ?? 0;
			if (s.firstInputTokens === null) s.firstInputTokens = (u.input ?? 0) + (u.cacheRead ?? 0);
			for (const c of content) {
				if (c.type === "text" && c.text?.trim()) {
					lines.push(`[ASSISTANT]\n${c.text.trim()}`);
					s.final = c.text.trim();
				} else if (c.type === "thinking" && c.thinking?.trim()) {
					lines.push(`[THINKING]\n${trunc(c.thinking.trim(), 3000)}`);
				} else if (c.type === "toolCall" && c.name) {
					s.toolCalls++;
					s.tools[c.name] = (s.tools[c.name] ?? 0) + 1;
					const args = JSON.stringify(c.arguments ?? {});
					if (c.name === "read" && /\/skills\//.test(args)) s.skillReads++;
					else if (c.name === "bash" && /skills\//.test(args)) s.skillScriptRuns++;
					const a = (c.arguments ?? {}) as Record<string, unknown>;
					for (const k of ["path", "file_path", "filePath"]) if (typeof a[k] === "string") touched.add(a[k] as string);
					lines.push(`[ACTION] ${c.name} ${args}`);
				}
			}
			if (m.stopReason === "error") {
				s.modelErrors.push(m.errorMessage ?? "unknown");
				lines.push(`[ERROR] model error: ${m.errorMessage ?? ""}`);
			}
		} else if (m.role === "toolResult") {
			const text = content
				.filter((c) => c.type === "text")
				.map((c) => c.text ?? "")
				.join("");
			if (m.isError) s.toolErrors++;
			lines.push(`${m.isError ? "[ERROR]" : "[OBSERVATION]"} (${m.toolName ?? "?"})\n${trunc(text, OBS_TRUNC)}`);
		}
	}
	s.trajectory = lines.join("\n\n");
	s.touchedPaths = [...touched];
	return s;
}

/**
 * Leak tripwire on assembled text. Markers match as whole names, so a workspace file such
 * as `healthcheck.py` does not trip the marker `check.py`.
 */
export function leakHits(text: string, markers: string[]): string[] {
	return markers.filter((mk) => markerPattern(mk).test(text));
}

/** A marker as a whole name: not preceded by a word character, `.` or `-`, not followed by a word character or `-`. */
export const markerPattern = (marker: string, flags = "") => new RegExp(`(?<![\\w.-])${escapeRe(marker)}(?![\\w-])`, flags);
