import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

const made: string[] = [];
after(() => {
	for (const d of made) rmSync(d, { recursive: true, force: true });
});

/** A maker of temp folders named `<prefix>XXXXXX`, all removed when the test file ends. */
export const tempDirs = (prefix: string) => () => {
	const d = mkdtempSync(join(tmpdir(), prefix));
	made.push(d);
	return d;
};
