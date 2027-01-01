// Question sets for the skill evals: loading, validation and the no-copy rule against the skill descriptions.
// Validation functions are pure (they return error strings); only the load* functions touch the disk.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { sources } from "../../src/app/registry.ts";

export interface TriggerCase {
  id: string;
  vraag: string;
  verwacht: string | null;
  soort: "raak" | "bijna";
}

export interface RoutingCase {
  id: string;
  vraag: string;
  skills: string[];
  eerste_tool: string[];
}

export interface Violation {
  id: string;
  phrase: string;
}

export const ID_PREFIX: Readonly<Record<string, string>> = {
  "cbs-data": "cbs",
  "politie-data": "politie",
  "tweede-kamer": "tk",
  rechtspraak: "rs",
  wetten: "wet",
  rws: "rws",
  ndw: "ndw",
  rdw: "rdw",
  pdok: "pdok",
  luchtmeetnet: "lucht",
  knmi: "knmi",
  tenderned: "tn",
  bekendmakingen: "bm",
  raadsinformatie: "raad",
  algoritmeregister: "alg",
  rijksfinancien: "rf",
  woo: "woo",
  duo: "duo",
  rivm: "rivm",
  kiesraad: "kies",
  rijksmonumenten: "mon",
  overheidsorganisaties: "org",
  geneesmiddelen: "med",
  "overheid-data": "ovh",
  omgevingswet: "ow",
  kadaster: "kad",
  bodem: "bod",
  "dutch-data": "dd",
};

const MAX_QUESTION = 400;
const ROUTING_ID = /^route-\d{2,3}$/;
const TRIGGER_KEYS = ["id", "vraag", "verwacht", "soort"];
const ROUTING_KEYS = ["id", "vraag", "skills", "eerste_tool"];
const NON_ALNUM = /[^a-z0-9]+/g;
const DIACRITICS = /\p{M}+/gu;
const STRAIGHT_QUOTES = /"([^"]+)"/g;
const CURLY_QUOTES = /“([^”]+)”/g;
const JACCARD_MIN = 0.7;

// --- registry and skill names ---------------------------------------------------------------------------------------

/** Every tool name in the source registry (same way test/skills.test.ts builds it). */
export function registryToolNames(): Set<string> {
  const names = new Set<string>();
  for (const s of sources) for (const t of s.tools) names.add(t.name);
  return names;
}

/** Every source id in the registry, plus the CLI's `sources` command. */
export function registrySourceIds(): Set<string> {
  return new Set([...sources.map((s) => s.id), "sources"]);
}

/** The plugin's skills: the directory names under skills/. */
export function pluginSkillNames(root: string): Set<string> {
  const dir = join(root, "skills");
  return new Set(readdirSync(dir).filter((d) => statSync(join(dir, d)).isDirectory()));
}

// --- shape checks ---------------------------------------------------------------------------------------------------

export type Json = Record<string, unknown>;

export function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

export function checkKeys(where: string, o: Json, keys: readonly string[]): string[] {
  const have = Object.keys(o).sort().join(",");
  const want = [...keys].sort().join(",");
  return have === want ? [] : [`${where}: keys must be exactly ${keys.join(", ")} (got ${Object.keys(o).join(", ")})`];
}

export function checkVraag(where: string, vraag: unknown): string[] {
  if (typeof vraag !== "string") return [`${where}: vraag must be a string`];
  if (vraag.length === 0 || vraag !== vraag.trim()) return [`${where}: vraag must be non-empty and trimmed`];
  const problems: string[] = [];
  if (vraag.length > MAX_QUESTION) problems.push(`${where}: vraag longer than ${MAX_QUESTION} characters`);
  if (vraag.startsWith("-")) problems.push(`${where}: vraag must not start with "-"`);
  return problems;
}

export function whereOf(index: number, o: Json): string {
  return typeof o["id"] === "string" ? o["id"] : `#${index}`;
}

// --- trigger cases --------------------------------------------------------------------------------------------------

function checkTriggerSemantics(where: string, skill: string, o: Json, known: ReadonlySet<string>): string[] {
  const { id, verwacht, soort } = o;
  const problems: string[] = [];
  if (soort !== "raak" && soort !== "bijna") problems.push(`${where}: soort must be raak or bijna`);
  if (verwacht !== null && (typeof verwacht !== "string" || !known.has(verwacht))) {
    problems.push(`${where}: verwacht must be null or a plugin skill`);
  }
  const prefix = ID_PREFIX[skill];
  const match = typeof id === "string" ? /^([a-z]+)-(raak|bijna)-\d{2}$/.exec(id) : null;
  if (!match || match[1] !== prefix) problems.push(`${where}: id must match ^${prefix ?? "?"}-(raak|bijna)-\\d{2}$`);
  else if (match[2] !== soort) problems.push(`${where}: soort ${String(soort)} differs from the id`);
  if (soort === "raak" && verwacht !== skill) problems.push(`${where}: a raak case must expect ${skill}`);
  if (soort === "bijna" && verwacht === skill) problems.push(`${where}: a bijna case must not expect ${skill}`);
  return problems;
}

function checkTriggerCase(index: number, skill: string, c: unknown, known: ReadonlySet<string>): string[] {
  if (!isObject(c)) return [`#${index}: not an object`];
  const where = whereOf(index, c);
  const shape = checkKeys(where, c, TRIGGER_KEYS);
  if (shape.length > 0) return shape;
  if (typeof c["id"] !== "string") return [`${where}: id must be a string`];
  return [...checkVraag(where, c["vraag"]), ...checkTriggerSemantics(where, skill, c, known)];
}

/** Errors for the contents of `evals/triggers/<skill>.json`. */
export function validateTriggerCases(skill: string, data: unknown, known: ReadonlySet<string>): string[] {
  if (!Array.isArray(data)) return [`${skill}: file must contain an array`];
  return data.flatMap((c, i) => checkTriggerCase(i, skill, c, known));
}

// --- routing cases --------------------------------------------------------------------------------------------------

function checkRoutingSemantics(where: string, o: Json, known: ReadonlySet<string>, tools: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  if (typeof o["id"] !== "string" || !ROUTING_ID.test(o["id"])) problems.push(`${where}: id must match ${ROUTING_ID.source}`);
  const skills = o["skills"];
  const first = o["eerste_tool"];
  if (!isStringArray(skills)) problems.push(`${where}: skills must be an array of strings`);
  else for (const s of skills) if (!known.has(s)) problems.push(`${where}: unknown skill ${s}`);
  if (!isStringArray(first) || first.length === 0) problems.push(`${where}: eerste_tool must be a non-empty array of strings`);
  else for (const t of first) if (!tools.has(t)) problems.push(`${where}: unknown tool ${t}`);
  return problems;
}

function checkRoutingCase(index: number, c: unknown, known: ReadonlySet<string>, tools: ReadonlySet<string>): string[] {
  if (!isObject(c)) return [`#${index}: not an object`];
  const where = whereOf(index, c);
  const shape = checkKeys(where, c, ROUTING_KEYS);
  if (shape.length > 0) return shape;
  return [...checkVraag(where, c["vraag"]), ...checkRoutingSemantics(where, c, known, tools)];
}

/** Errors for the contents of `evals/routing.json`. */
export function validateRoutingCases(
  data: unknown,
  known: ReadonlySet<string>,
  tools: ReadonlySet<string>,
): string[] {
  if (!Array.isArray(data)) return ["routing: file must contain an array"];
  return data.flatMap((c, i) => checkRoutingCase(i, c, known, tools));
}

// --- cross-file checks and no-copy rule ------------------------------------------------------------------------------

/** Lowercase, no diacritics, every non-alphanumeric run one space. */
export function normalise(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(DIACRITICS, "").replace(NON_ALNUM, " ").trim();
}

/** Errors for ids and question texts that occur twice across all given cases. */
export function validateUnique(cases: readonly { id: string; vraag: string }[]): string[] {
  const ids = new Set<string>();
  const texts = new Map<string, string>();
  const errors: string[] = [];
  for (const c of cases) {
    if (ids.has(c.id)) errors.push(`duplicate id ${c.id}`);
    ids.add(c.id);
    const key = normalise(c.vraag);
    const other = texts.get(key);
    if (other !== undefined) errors.push(`duplicate question: ${c.id} repeats ${other}`);
    else texts.set(key, c.id);
  }
  return errors;
}

/** Every phrase in straight or curly double quotes. */
export function quotedPhrases(description: string): string[] {
  const found: { index: number; text: string }[] = [];
  for (const re of [STRAIGHT_QUOTES, CURLY_QUOTES]) {
    for (const m of description.matchAll(re)) found.push({ index: m.index ?? 0, text: m[1] ?? "" });
  }
  return found.sort((a, b) => a.index - b.index).map((f) => f.text);
}

function unquoteScalar(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return raw.slice(1, -1);
    }
  }
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) return raw.slice(1, -1).replaceAll("''", "'");
  return raw;
}

/** The frontmatter `description:` of a SKILL.md (plain, quoted or folded/literal block); "" when absent. */
export function descriptionFromSkillMd(text: string): string {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (front === undefined) return "";
  const lines = front.split(/\r?\n/);
  const at = lines.findIndex((l) => l.startsWith("description:"));
  if (at < 0) return "";
  const head = (lines[at] ?? "").slice("description:".length).trim();
  if (head !== ">" && head !== "|" && head !== ">-" && head !== "|-") return unquoteScalar(head);
  const body: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (!/^\s/.test(l)) break;
    body.push(l.trim());
  }
  return body.join(" ");
}

function words(s: string): Set<string> {
  return new Set(s.split(" ").filter(Boolean));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

interface PreparedPhrase {
  phrase: string;
  padded: string;
  words: Set<string>;
}

function prepare(phrases: readonly string[]): PreparedPhrase[] {
  return phrases
    .map((phrase) => ({ phrase, norm: normalise(phrase) }))
    .filter((p) => p.norm !== "")
    .map((p) => ({ phrase: p.phrase, padded: ` ${p.norm} `, words: words(p.norm) }));
}

function copies(qNorm: string, qWords: Set<string>, p: PreparedPhrase): boolean {
  const q = ` ${qNorm} `;
  if (p.words.size >= 2 && q.includes(p.padded)) return true;
  if (p.padded.includes(q)) return true;
  return jaccard(qWords, p.words) >= JACCARD_MIN;
}

/**
 * Questions that copy, contain, sit inside or closely resemble a quoted phrase from a skill description.
 * Small data (about 250 cases x 80 phrases), so a plain nested loop is fine.
 */
export function copyViolations(cases: readonly { id: string; vraag: string }[], phrases: readonly string[]): Violation[] {
  const prepared = prepare(phrases);
  const out: Violation[] = [];
  for (const c of cases) {
    const qNorm = normalise(c.vraag);
    const qWords = words(qNorm);
    for (const p of prepared) if (copies(qNorm, qWords, p)) out.push({ id: c.id, phrase: p.phrase });
  }
  return out;
}

// --- loading --------------------------------------------------------------------------------------------------------

export interface LoadedSets {
  triggers: Map<string, TriggerCase[]>;
  routing: RoutingCase[];
  errors: string[];
}

export function readJson(file: string): { data: unknown; error?: string } {
  try {
    return { data: JSON.parse(readFileSync(file, "utf8")) as unknown };
  } catch (e) {
    return { data: null, error: `${file}: ${e instanceof Error ? e.message : String(e)}` };
  }
}

function loadTriggerFiles(root: string, known: ReadonlySet<string>, errors: string[]): Map<string, TriggerCase[]> {
  const out = new Map<string, TriggerCase[]>();
  const dir = join(root, "evals", "triggers");
  if (!existsSync(dir)) return out;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const skill = file.slice(0, -".json".length);
    if (!known.has(skill)) {
      errors.push(`evals/triggers/${file}: not a plugin skill`);
      continue;
    }
    const { data, error } = readJson(join(dir, file));
    if (error) errors.push(error);
    else {
      const problems = validateTriggerCases(skill, data, known);
      errors.push(...problems.map((p) => `evals/triggers/${file}: ${p}`));
      if (problems.length === 0) out.set(skill, data as TriggerCase[]);
    }
  }
  return out;
}

function loadRoutingFile(root: string, known: ReadonlySet<string>, errors: string[]): RoutingCase[] {
  const file = join(root, "evals", "routing.json");
  if (!existsSync(file)) return [];
  const { data, error } = readJson(file);
  if (error) {
    errors.push(error);
    return [];
  }
  const problems = validateRoutingCases(data, known, registryToolNames());
  errors.push(...problems.map((p) => `evals/routing.json: ${p}`));
  return problems.length === 0 ? (data as RoutingCase[]) : [];
}

/** Quoted phrases from every plugin skill's description. */
export function allQuotedPhrases(root: string, skills: Iterable<string>): string[] {
  const out: string[] = [];
  for (const s of skills) {
    const md = readFileSync(join(root, "skills", s, "SKILL.md"), "utf8");
    out.push(...quotedPhrases(descriptionFromSkillMd(md)));
  }
  return out;
}

/** Loads and validates every set file under <root>/evals. Missing files or directories mean empty sets. */
export function loadSets(root: string): LoadedSets {
  const known = pluginSkillNames(root);
  const errors: string[] = [];
  const triggers = loadTriggerFiles(root, known, errors);
  const routing = loadRoutingFile(root, known, errors);
  const all: { id: string; vraag: string }[] = [...[...triggers.values()].flat(), ...routing];
  errors.push(...validateUnique(all));
  for (const v of copyViolations(all, allQuotedPhrases(root, known))) {
    errors.push(`${v.id}: copies a quoted phrase from a skill description: "${v.phrase}"`);
  }
  return { triggers, routing, errors };
}
