import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { STATE_DIR_NAME } from "./agentdir.ts";
import type { Tree } from "./tree.ts";
import { parseJson, readJsonAs, writeJson } from "./util.ts";

export interface Config {
	/** The model being improved (provider/model). Default: the session's current model. */
	worker?: string;
	/** The model that edits the harness (provider/model). Asked for on first use. */
	improver?: string;
	/** Max in-flight model requests per provider. Asked for on first use of each provider. */
	concurrency: Record<string, number>;
	workerTimeoutSec: number;
	editorTimeoutSec: number;
	/** Hard cap on the always-on text (sent with every request). */
	alwaysOnMax: number;
	/** Runs per arm on each --verify task. */
	verifyRuns: number;
	/** Command used to start pi (default: the running pi). */
	piCommand?: readonly string[];
}

export const DEFAULTS: Config = {
	concurrency: {},
	workerTimeoutSec: 900,
	editorTimeoutSec: 1200,
	alwaysOnMax: 4000,
	verifyRuns: 5,
};

export interface Paths {
	agentDir: string;
	state: string; // small, durable: config, library, installed overlay, backups, reports
	work: string; // big, disposable: run folders, config copies
}

export function paths(agentDir: string): Paths {
	const cache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
	return { agentDir, state: join(agentDir, STATE_DIR_NAME), work: join(cache, "pi-autotune") };
}

const Positive = Schema.Number.check(Schema.isGreaterThanOrEqualTo(1));

/** config.json as the user may write it: every key optional. */
const ConfigFile = Schema.Struct({
	worker: Schema.optionalKey(Schema.String),
	improver: Schema.optionalKey(Schema.String),
	concurrency: Schema.optionalKey(Schema.Record(Schema.String, Positive)),
	workerTimeoutSec: Schema.optionalKey(Positive),
	editorTimeoutSec: Schema.optionalKey(Positive),
	alwaysOnMax: Schema.optionalKey(Positive),
	verifyRuns: Schema.optionalKey(Positive),
	piCommand: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
});

/** config.json exists but is not valid; nothing runs until the user fixes it. */
export class ConfigInvalid extends Schema.TaggedError<ConfigInvalid>()("ConfigInvalid", { file: Schema.String, issue: Schema.String }) {
	override get message() {
		return `${this.file} is not valid: ${this.issue}`;
	}
}

/** The config with defaults filled in. Throws ConfigInvalid for a config.json that does not decode. */
export function loadConfig(p: Paths): Config {
	const file = join(p.state, "config.json");
	if (!existsSync(file)) return { ...DEFAULTS };
	const text = readFileSync(file, "utf8");
	const json = parseJson(text);
	if (json === undefined) throw new ConfigInvalid({ file, issue: "not JSON" });
	try {
		return { ...DEFAULTS, ...Schema.decodeUnknownSync(ConfigFile)(json) };
	} catch (e) {
		throw new ConfigInvalid({ file, issue: (e as Error).message });
	}
}

export function saveConfig(p: Paths, c: Config): void {
	writeJson(join(p.state, "config.json"), c);
}

/** What /learn applied last time (the part of the harness it owns and may replace). */
export interface Installed {
	overlay: Tree;
	installedAt: string;
	job: string;
	backup: string;
}

const InstalledFile = Schema.Struct({
	overlay: Schema.Record(Schema.String, Schema.String),
	installedAt: Schema.String,
	job: Schema.String,
	backup: Schema.String,
});

/** Null when nothing was applied, or when installed.json is unreadable. */
export function loadInstalled(p: Paths): Installed | null {
	return readJsonAs(Schema.NullOr(InstalledFile), join(p.state, "installed.json"), null);
}
