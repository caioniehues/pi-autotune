import { cpSync, existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { type Effect, Schema } from "effect";
import { readTreeSync, type Tree, treesEqual, under, writeTreeSync } from "./tree.ts";
import { escapeRe, type FsError, fsTry, mkdirpSync, readJsonAsSync, rmrfSync, writeJsonSync, writeTextSync } from "./util.ts";

/*
 * The library R of the improvement harness (Harness², §2.3, Eq. 4):
 *
 *     R_{t+1} = Update(R_t, H*_t, D_t)
 *
 * Each entry is the full adopted harness of a task plus an EXPERIENCE.md (situation,
 * lessons, supporting evidence), added only when a contrast between runs supports it, and
 * listed in an index that later sessions inspect on demand. Later editors reuse entries
 * selectively, through Propose, and re-verify them.
 *
 * Beyond the paper (its Appendix G names these as next steps: "revise outdated
 * experience", "consolidate overlapping components", "refine retrieval"):
 *   - every reuse of an entry is recorded: which task, whether an editor cited it, how much
 *     of the new harness came from it (the paper's provenance/containment measure, App. E.2),
 *     and whether that material survived the probes into the adopted harness;
 *   - the reflector revises the EXPERIENCE.md of entries a task reused, with that task's
 *     rollout evidence, and retires entries that the evidence contradicts or supersedes;
 *   - the index shows that history, so later editors can weigh entries by how they held up.
 * None of this uses a score: it is all behavioral evidence from runs.
 */

export interface Use {
	job: string;
	task: string;
	at: string;
	/** An editor or the composer named this entry in its notes. */
	cited: boolean;
	/** Share of the new harness's added lines found in this entry (max over candidates). */
	containment: number;
	/** That material is still in the adopted harness after probe and compose. */
	kept: boolean;
}

export interface EntryStats {
	domain: string;
	created: string;
	job: string;
	task: string;
	uses: Use[];
	revisions: Array<{ job: string; task: string; at: string; summary: string }>;
	status: "active" | "retired";
	retiredReason?: string;
}

/** A library entry counts as reused when at least this share of a candidate came from it. */
export const REUSE_MIN = 0.2;

/** How one task used one library entry. */
export interface UsedEntry {
	entry: string;
	/** An editor or the composer named the entry in its notes. */
	cited: boolean;
	/** Largest share of a candidate's new lines taken from the entry. */
	containment: number;
	/** The entry's material is still in the adopted harness after probe and compose. */
	kept: boolean;
}

/** What the library update did. */
export interface UpdateResult {
	revised: string[];
	retired: string[];
	/** The task's own entry was added (or replaced). */
	added: boolean;
}

const UseFile = Schema.Struct({
	job: Schema.String,
	task: Schema.String,
	at: Schema.String,
	cited: Schema.Boolean,
	containment: Schema.Number,
	kept: Schema.Boolean,
});
const RevisionFile = Schema.Struct({ job: Schema.String, task: Schema.String, at: Schema.String, summary: Schema.String });

/** stats.json; every key optional, so entries from older versions still decode. */
const StatsFile = Schema.Struct({
	domain: Schema.optionalKey(Schema.String),
	created: Schema.optionalKey(Schema.String),
	job: Schema.optionalKey(Schema.String),
	task: Schema.optionalKey(Schema.String),
	uses: Schema.optionalKey(Schema.Array(UseFile)),
	revisions: Schema.optionalKey(Schema.Array(RevisionFile)),
	status: Schema.optionalKey(Schema.Literals(["active", "retired"])),
	retiredReason: Schema.optionalKey(Schema.String),
});

const ARCHIVE = "_archive";

export function domainOf(experience: string): string {
	const m = /^##\s*Domain\s*\n+\s*([^\n]+)/im.exec(experience);
	return (
		(m?.[1] ?? "general")
			.trim()
			.replace(/[`*]/g, "")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "") || "general"
	);
}

/** "## Status\nretired: <reason>" retires an entry. */
export function retiredReason(experience: string): string | null {
	const m = /^##\s*Status\s*\n+\s*retired\b[:\s-]*([^\n]*)/im.exec(experience);
	return m ? m[1].trim() || "retired by the reflector" : null;
}

function cueOf(experience: string): string {
	const m = /##\s*Situation\s*\n([\s\S]+?)(\n##|$)/.exec(experience);
	return (m ? m[1] : experience).replace(/\s+/g, " ").trim().slice(0, 220);
}

/** The library entries that notes name: as `<entry>/` or the bare entry id. */
export function citedIn(entries: readonly string[], notes: string): string[] {
	return entries.filter((e) => new RegExp(`(?<![\\w-])${escapeRe(e)}(?![\\w-])`).test(notes));
}

/** Which library entries a task's editors and composer named. */
export interface Citations {
	/** Named anywhere in the editors' or the composer's notes. */
	cited: string[];
	/** Named on a composer line that kept or revised a component. */
	kept: string[];
}

/** Read the citations out of the free-text notes that the editors and the composer wrote. */
export function citations(entries: readonly string[], editorNotes: readonly string[], composeNotes: string): Citations {
	const keptLines = composeNotes
		.split("\n")
		.filter((l) => /^[\s>*`-]*(kept|revised)\b/i.test(l))
		.join("\n");
	return { cited: citedIn(entries, [...editorNotes, composeNotes].join("\n")), kept: citedIn(entries, keptLines) };
}

/**
 * The library on disk. Every public method is an Effect; the private `...Sync` helpers do the
 * file work and run only inside one of them.
 */
export class Library {
	readonly dir: string;
	constructor(dir: string) {
		this.dir = dir;
	}

	/** Active entries, oldest first. */
	entries(): Effect.Effect<string[], FsError> {
		return fsTry(() => this.entriesSync());
	}

	experience(e: string): Effect.Effect<string, FsError> {
		return fsTry(() => this.experienceSync(e));
	}

	harness(e: string): Effect.Effect<Tree, FsError> {
		return fsTry(() => this.harnessSync(e));
	}

	names(e: string): Effect.Effect<string[], FsError> {
		return fsTry(() => [...readJsonAsSync(Schema.Array(Schema.String), join(this.dir, e, "names.json"), [])]);
	}

	/** Missing or unreadable stats get defaults, with the domain read from EXPERIENCE.md. */
	stats(e: string): Effect.Effect<EntryStats, FsError> {
		return fsTry(() => this.statsSync(e));
	}

	/**
	 * How a task used the entries it could see (all but its own): cited by name in the notes,
	 * material taken into a candidate (provenance), and whether that material survived probe
	 * and compose into the adopted harness. Also returns the adopted harness's provenance.
	 */
	assessReuse(o: {
		task: string;
		base: Tree;
		candidates: Tree[];
		adopted: Tree;
		citations: Citations;
	}): Effect.Effect<{ used: UsedEntry[]; provenance: Record<string, number> }, FsError> {
		return fsTry(() => {
			const changed = !treesEqual(o.adopted, o.base);
			const entries = this.entriesSync().filter((x) => x !== o.task);
			const harness = (e: string) => this.harnessSync(e);
			const provAdopted = changed ? provenance(o.adopted, o.base, entries, harness) : {};
			const provCands = o.candidates.map((c) => provenance(c, o.base, entries, harness));
			const used = entries
				.map((e) => {
					const containment = Math.max(0, ...provCands.map((pc) => pc[e] ?? 0));
					return {
						entry: e,
						cited: o.citations.cited.includes(e),
						containment,
						kept: changed && ((provAdopted[e] ?? 0) >= REUSE_MIN || o.citations.kept.includes(e)),
					};
				})
				.filter((u) => u.cited || u.containment >= REUSE_MIN);
			return { used, provenance: provAdopted };
		});
	}

	/**
	 * R_{t+1} = Update(R_t, H*_t, D_t) after one task: record each use, apply the reflector's
	 * rewrites of the entries the task used, and add the task's own entry when the reflector
	 * wrote an experience. A rewrite counts only when it changes the entry and is still an
	 * experience note (a "## Lessons" section) or a retirement ("## Status" retired), not a wipe.
	 */
	update(o: {
		job: string;
		task: string;
		used: UsedEntry[];
		rewrites: Record<string, string>;
		experience: string | null;
		adopted: Tree;
		names: string[];
	}): Effect.Effect<UpdateResult, FsError> {
		return fsTry(() => {
			const at = new Date().toISOString();
			for (const u of o.used) this.recordUse(u.entry, { job: o.job, task: o.task, at, cited: u.cited, containment: u.containment, kept: u.kept });
			const result: UpdateResult = { revised: [], retired: [], added: false };
			for (const [e, text] of Object.entries(o.rewrites)) {
				const why = retiredReason(text);
				if (text === this.experienceSync(e) || !(/^##\s*Lessons/im.test(text) || why)) continue;
				this.revise(e, text, o.job, o.task, why ? `retired: ${why}` : "revised with this task's evidence");
				result.revised.push(e);
				if (why) {
					this.retire(e, why);
					result.retired.push(e);
				}
			}
			if (o.experience) {
				this.add(o.task, o.adopted, o.experience, o.names, o.job, o.task);
				result.added = true;
			}
			this.writeIndex();
			return result;
		});
	}

	/** One line per active entry, grouped by domain, with its reuse history. */
	indexText(exclude: string[] = []): Effect.Effect<string, FsError> {
		return fsTry(() => this.indexTextSync(exclude));
	}

	/** What a model session gets, under `library/`: active entries (harness + EXPERIENCE.md) and the index. */
	exportTree(exclude: string[] = []): Effect.Effect<Tree, FsError> {
		return fsTry(() => {
			const out: Tree = { "library/INDEX.md": this.indexTextSync(exclude) };
			for (const e of this.entriesSync().filter((x) => !exclude.includes(x))) {
				Object.assign(out, under(`library/${e}/harness`, this.harnessSync(e)));
				out[`library/${e}/EXPERIENCE.md`] = this.experienceSync(e);
			}
			return out;
		});
	}

	private entriesSync(): string[] {
		if (!existsSync(this.dir)) return [];
		return readdirSync(this.dir)
			.filter((e) => e !== ARCHIVE && existsSync(join(this.dir, e, "EXPERIENCE.md")))
			.filter((e) => this.statsSync(e).status === "active")
			.sort((a, b) => this.statsSync(a).created.localeCompare(this.statsSync(b).created));
	}

	private experienceSync(e: string): string {
		return readFileSync(join(this.dir, e, "EXPERIENCE.md"), "utf8");
	}

	private harnessSync(e: string): Tree {
		return readTreeSync(join(this.dir, e, "harness"));
	}

	private statsSync(e: string): EntryStats {
		const s = readJsonAsSync(StatsFile, join(this.dir, e, "stats.json"), {});
		const exp = existsSync(join(this.dir, e, "EXPERIENCE.md")) ? this.experienceSync(e) : "";
		return {
			domain: s.domain ?? domainOf(exp),
			created: s.created ?? "",
			job: s.job ?? "",
			task: s.task ?? e,
			uses: [...(s.uses ?? [])],
			revisions: [...(s.revisions ?? [])],
			status: s.status ?? "active",
			retiredReason: s.retiredReason,
		};
	}

	private saveStats(e: string, s: EntryStats): void {
		writeJsonSync(join(this.dir, e, "stats.json"), s);
	}

	private add(e: string, harness: Tree, experience: string, names: string[], job: string, task: string): void {
		const d = join(this.dir, e);
		// Re-learning the same task replaces its entry but keeps the entry's track record.
		const prior = existsSync(join(d, "EXPERIENCE.md")) ? this.statsSync(e) : null;
		if (prior) cpSync(join(d, "EXPERIENCE.md"), join(this.dir, `${e}.EXPERIENCE.prev.md`));
		rmrfSync(d);
		writeTreeSync(harness, join(d, "harness"));
		writeTextSync(join(d, "EXPERIENCE.md"), experience);
		writeJsonSync(join(d, "names.json"), names);
		this.saveStats(e, {
			domain: domainOf(experience),
			created: prior?.created || new Date().toISOString(),
			job,
			task,
			uses: prior?.uses ?? [],
			revisions: [...(prior?.revisions ?? []), ...(prior ? [{ job, task, at: new Date().toISOString(), summary: "re-learned from the same task" }] : [])],
			status: "active",
		});
	}

	private recordUse(e: string, use: Use): void {
		const s = this.statsSync(e);
		s.uses.push(use);
		this.saveStats(e, s);
	}

	/** Replace an entry's EXPERIENCE.md with the reflector's revision; the old one is kept. */
	private revise(e: string, experience: string, job: string, task: string, summary: string): void {
		const s = this.statsSync(e);
		const n = s.revisions.length + 1;
		cpSync(join(this.dir, e, "EXPERIENCE.md"), join(this.dir, e, `EXPERIENCE.v${n}.md`));
		writeTextSync(join(this.dir, e, "EXPERIENCE.md"), experience);
		s.revisions.push({ job, task, at: new Date().toISOString(), summary });
		s.domain = domainOf(experience) === "general" ? s.domain : domainOf(experience);
		this.saveStats(e, s);
	}

	/** Retired entries leave the index and every model's context; nothing is deleted. */
	private retire(e: string, reason: string): void {
		const s = this.statsSync(e);
		s.status = "retired";
		s.retiredReason = reason;
		this.saveStats(e, s);
		mkdirpSync(join(this.dir, ARCHIVE));
		rmrfSync(join(this.dir, ARCHIVE, e));
		renameSync(join(this.dir, e), join(this.dir, ARCHIVE, e));
	}

	private indexTextSync(exclude: string[]): string {
		const rows = this.entriesSync()
			.filter((e) => !exclude.includes(e))
			.map((e) => ({ e, s: this.statsSync(e) }));
		const domains = [...new Set(rows.map((r) => r.s.domain))].sort();
		const out = ["# Library index", ""];
		if (!rows.length) out.push("(empty)");
		for (const d of domains) {
			out.push(`## ${d}`, "");
			for (const { e, s } of rows.filter((r) => r.s.domain === d)) {
				const reused = s.uses.length;
				const kept = s.uses.filter((u) => u.kept).length;
				const hist = reused ? `reused ${reused}×, kept after probing ${kept}×` : "not reused yet";
				out.push(`- \`${e}/\`: ${cueOf(this.experienceSync(e))}  _(${hist}${s.revisions.length ? `; revised ${s.revisions.length}×` : ""})_`);
			}
			out.push("");
		}
		return `${out.join("\n").trimEnd()}\n`;
	}

	private writeIndex(): void {
		mkdirpSync(this.dir);
		writeTextSync(join(this.dir, "INDEX.md"), this.indexTextSync([]));
	}
}

// ---------------------------------------------------------------- provenance (App. E.2)

function meaningful(line: string): boolean {
	const t = line.trim();
	if (t.length < 12) return false;
	if (/^(---|```|name:|description:|#+\s*$)/.test(t)) return false;
	return /[A-Za-z]{3}/.test(t);
}

const norm = (l: string) => l.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Containment: the share of non-boilerplate lines that `next` adds over `base` and that
 * appear in `source`. 1 = everything new was taken from the source.
 */
export function containment(next: string, base: string, source: string): number {
	const baseLines = new Set(base.split("\n").map(norm));
	const added = next.split("\n").filter((l) => meaningful(l) && !baseLines.has(norm(l)));
	if (!added.length) return 0;
	const src = new Set(source.split("\n").map(norm));
	return added.filter((l) => src.has(norm(l))).length / added.length;
}

/** Per library entry: how much of `tree` (over `base`) came from that entry, same component paths. */
export function provenance(tree: Tree, base: Tree, entries: readonly string[], harness: (entry: string) => Tree): Record<string, number> {
	const out: Record<string, number> = {};
	for (const e of entries) {
		const h = harness(e);
		let added = 0;
		let found = 0;
		for (const [path, text] of Object.entries(tree)) {
			if (text === base[path]) continue;
			const baseLines = new Set((base[path] ?? "").split("\n").map(norm));
			const lines = text.split("\n").filter((l) => meaningful(l) && !baseLines.has(norm(l)));
			added += lines.length;
			// Same component: the same path, or (for a skill copied under a new name) the same
			// file inside any of the entry's skills.
			const sub = /^skills\/[^/]+\/(.+)$/.exec(path)?.[1];
			const sources =
				h[path] !== undefined
					? [h[path]]
					: sub
						? Object.entries(h)
								.filter(([q]) => q.startsWith("skills/") && q.endsWith(`/${sub}`))
								.map(([, t]) => t)
						: [];
			const srcSet = new Set(sources.join("\n").split("\n").map(norm));
			found += lines.filter((l) => srcSet.has(norm(l))).length;
		}
		out[e] = added ? Math.round((1000 * found) / added) / 1000 : 0;
	}
	return out;
}
