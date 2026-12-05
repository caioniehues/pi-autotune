import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Effect, Option, Schema } from "effect";

export function sha256(data: string | Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

/** A file-system call failed (permissions, a full disk, a path that is not what we expect). */
export class FsError extends Schema.TaggedError<FsError>()("FsError", { reason: Schema.String }) {
	override get message() {
		return this.reason;
	}
}

/**
 * Run synchronous file-system work as an Effect: a thrown error becomes FsError. Every file
 * read and write goes through this, so a failed one is a typed error and never a throw.
 */
export const fsTry = <A>(f: () => A): Effect.Effect<A, FsError> =>
	Effect.try({ try: f, catch: (e) => new FsError({ reason: e instanceof Error ? e.message : String(e) }) });

export const mkdirp = (dir: string): Effect.Effect<string, FsError> => fsTry(() => mkdirpSync(dir));

export const rmrf = (path: string): Effect.Effect<void, FsError> => fsTry(() => rmrfSync(path));

export const exists = (path: string): Effect.Effect<boolean> => Effect.sync(() => existsSync(path));

export const readText = (path: string): Effect.Effect<string, FsError> => fsTry(() => readFileSync(path, "utf8"));

export const writeText = (path: string, text: string): Effect.Effect<void, FsError> => fsTry(() => writeTextSync(path, text));

export const writeJson = (path: string, value: unknown): Effect.Effect<void, FsError> => fsTry(() => writeJsonSync(path, value));

/** Read a JSON file and decode it; `fallback` stands in for a missing, unreadable or invalid file. */
export const readJsonAs = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, path: string, fallback: S["Type"]): Effect.Effect<S["Type"]> =>
	Effect.sync(() => readJsonAsSync(schema, path, fallback));

// The synchronous forms, for compound file work that runs inside one fsTry.

export function mkdirpSync(dir: string): string {
	mkdirSync(dir, { recursive: true });
	return dir;
}

export function rmrfSync(path: string): void {
	rmSync(path, { recursive: true, force: true });
}

export function writeTextSync(path: string, text: string): void {
	mkdirpSync(dirname(path));
	writeFileSync(path, text);
}

export function writeJsonSync(path: string, value: unknown): void {
	writeTextSync(path, `${JSON.stringify(value, null, 1)}\n`);
}

export function readJsonAsSync<S extends Schema.ConstraintDecoder<unknown>>(schema: S, path: string, fallback: S["Type"]): S["Type"] {
	if (!existsSync(path)) return fallback;
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return fallback;
	}
	return Option.getOrElse(Schema.decodeUnknownOption(schema)(parseJson(text)), () => fallback);
}

/** Parse JSON, or `undefined` when it is not JSON. */
export function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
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
