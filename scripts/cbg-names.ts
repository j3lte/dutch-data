/**
 * The assessed names of the CBG register: every distinct excipient and active substance name that somebody has judged
 * for the table in src/sources/cbg/ingredients.ts. A name that is not listed is "unclear" for every ingredient.
 *
 *   bun scripts/cbg-names.ts <metadata.csv>           what the file holds that the list does not, and the reverse
 *   bun scripts/cbg-names.ts <metadata.csv> --write   add the new names, marked "?" (unclear for everything)
 *
 * After --write, judge each new name: keep "?" (content not given), use "*" (of biological origin) or remove the mark,
 * and add it to ingredients.ts where it holds, or may hold, an ingredient.
 */
import { readFile, writeFile } from "node:fs/promises";
import { ASSESSED } from "../src/sources/cbg/assessed.ts";
import { registerReader } from "../src/sources/cbg/file.ts";

const TARGET = new URL("../src/sources/cbg/assessed.ts", import.meta.url);

const [path, flag] = process.argv.slice(2);
if (!path) throw new Error("usage: bun scripts/cbg-names.ts <metadata.csv> [--write]");

const reader = registerReader();
reader.push(new Uint8Array(await readFile(path)));
const { dict } = reader.finish({ etag: null, bestandVan: null });
const inFile = new Set([...dict.hulp, ...dict.stof]);

const listed = new Map(ASSESSED.split("\n").map((l) => [l.replace(/^[?*]/, ""), l]));
const fresh = [...inFile].filter((n) => !listed.has(n)).sort();
const gone = [...listed.keys()].filter((n) => !inFile.has(n));
console.log(`${inFile.size} names in the file, ${listed.size} assessed, ${fresh.length} not assessed, ${gone.length} no longer in the file (kept).`);
for (const name of fresh) console.log(`  ${name}`);

if (flag === "--write" && fresh.length > 0) {
  for (const name of fresh) listed.set(name, `?${name}`);
  const lines = [...listed.keys()].sort().map((n) => listed.get(n) as string);
  if (lines.some((l) => /[`\\]|\$\{/.test(l))) throw new Error("a name cannot be written in a template string: escape it by hand");
  const source = await readFile(TARGET, "utf8");
  await writeFile(TARGET, source.replace(/= `[^`]*`/, () => `= \`${lines.join("\n")}\``));
  console.log(`Added ${fresh.length} names, marked "?".`);
}
