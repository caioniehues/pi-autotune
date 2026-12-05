import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Option, Schema } from "effect";

export function sha256(data: string | Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

export function mkdirp(dir: string): string {
	mkdirSync(dir, { recursive: true });
	return dir;
}

export function rmrf(path: string): void {
	rmSync(path, { recursive: true, force: true });
}

export function writeText(path: string, text: string): void {
	mkdirp(dirname(path));
	writeFileSync(path, text);
}

export function writeJson(path: string, value: unknown): void {
	writeText(path, `${JSON.stringify(value, null, 1)}\n`);
}

export function readJson<T>(path: string, fallback: T): T {
	if (!existsSync(path)) return fallback;
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return fallback;
	}
}

/** Parse JSON, or `undefined` when it is not JSON. */
export function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** Read a JSON file and decode it; `fallback` stands in for a missing, unreadable or invalid file. */
export function readJsonAs<S extends Schema.ConstraintDecoder<unknown>>(schema: S, path: string, fallback: S["Type"]): S["Type"] {
	if (!existsSync(path)) return fallback;
	return Option.getOrElse(Schema.decodeUnknownOption(schema)(parseJson(readFileSync(path, "utf8"))), () => fallback);
}

/** Decode each line of a JSONL text; lines that are not valid are skipped. */
export function decodeJsonLines<S extends Schema.ConstraintDecoder<unknown>>(schema: S, text: string): S["Type"][] {
	const decode = Schema.decodeUnknownOption(schema);
	return text.split("\n").flatMap((line) => (line.trim() ? Option.toArray(decode(parseJson(line))) : []));
}

/** Keep head and tail of a long text; the middle is replaced by a marker. */
export function trunc(s: string, n: number): string {
	if (s.length <= n) return s;
	const half = Math.floor(n / 2);
	return `${s.slice(0, half)}\n...[${s.length - n} chars truncated]...\n${s.slice(-half)}`;
}

export function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function stamp(): string {
	return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}
