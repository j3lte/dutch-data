// Pure grading of one task run: numbers, ids, follow-through and the verdict. No model judges, no process or file access.
import type { Einde } from "./score.ts";

export interface ValueSpec {
  value: number;
  tolerance?: number;
}

export interface FollowSpec {
  to: string[];
  /** One id, or several of which any one counts. */
  id: string | string[];
}

export interface Expect {
  ids?: string[];
  values?: ValueSpec[];
  tools: string[];
  follow?: FollowSpec;
}

/** Ordered dutch-data calls and tool results of a run (transient, never stored in reports). */
export type TraceEvent = { kind: "call"; tool: string; input: string } | { kind: "result"; text: string };

export type Verdict = "correct" | "wrong" | "no-value" | "not-finished";

export interface GradeInput {
  expect: Expect;
  einde: Einde;
  answer: string;
  resultError: boolean;
  /** dutch-data tool names called (without prefix). */
  calledTools: readonly string[];
  trace: readonly TraceEvent[];
}

export interface Grade {
  idsOk: boolean;
  valuesOk: boolean;
  toolsOk: boolean;
  followOk: boolean | null;
  followCalled: boolean;
  verdict: Verdict;
}

// --- numbers --------------------------------------------------------------------------------------------------------

const SPACES = " \\u00a0\\u202f\\u2009";
const SCALE_WORDS = "miljoen(?:en)?|millions?|mln|miljard(?:en)?|billions?|mld|duizend|thousand";
const TOKEN = new RegExp(
  `([-\\u2212])?(\\d{1,3}(?:[${SPACES}.,]\\d{3})+(?!\\d)(?:[.,]\\d+)?|\\d+(?:[.,]\\d+)?)(?:[${SPACES}]?(${SCALE_WORDS})(?![\\p{L}]))?`,
  "giu",
);
const SEPARATOR = new RegExp(`[${SPACES}]`);
const SPACE_G = new RegExp(`[${SPACES}]`, "g");
const SIGN_BLOCKER = /[\p{L}\p{N}]/u;

function scaleOf(word: string): number {
  const w = word.toLowerCase();
  if (w.startsWith("miljoen") || w.startsWith("million") || w === "mln") return 1e6;
  if (w.startsWith("miljard") || w.startsWith("billion") || w === "mld") return 1e9;
  return 1e3;
}

/** One reading of a token: `thousands` separates groups of exactly three digits, `decimal` starts the fraction. */
function reading(body: string, thousands: string, decimal: string): number | null {
  const at = body.lastIndexOf(decimal);
  const intPart = at < 0 ? body : body.slice(0, at);
  const frac = at < 0 ? "" : body.slice(at + 1);
  if (intPart.includes(decimal) || !/^\d*$/.test(frac)) return null;
  const clean = intPart.replace(SPACE_G, " ");
  const groups = clean.split(new RegExp(`[ ${thousands.replace(".", "\\.")}]`));
  if (groups.some((g) => !/^\d+$/.test(g))) return null;
  if (groups.slice(1).some((g) => g.length !== 3) || (groups.length > 1 && (groups[0] ?? "").length > 3)) return null;
  return Number(`${groups.join("")}${frac === "" ? "" : `.${frac}`}`);
}

function readings(body: string): number[] {
  const hasSep = /[.,\u00a0\u202f\u2009 ]/.test(body);
  if (!hasSep) return [Number(body)];
  const out = [reading(body, ".", ","), reading(body, ",", ".")];
  return out.filter((n): n is number => n !== null && Number.isFinite(n));
}

// Number words: English zero..twenty, Dutch nul, twee..twintig, één/eén. Not "een" (the article "a").
const WORD_VALUES: ReadonlyMap<string, number> = new Map([
  ...["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"].map((w, i): [string, number] => [w, i]),
  ...["nul", "één", "twee", "drie", "vier", "vijf", "zes", "zeven", "acht", "negen", "tien", "elf", "twaalf", "dertien", "veertien", "vijftien", "zestien", "zeventien", "achttien", "negentien", "twintig"].map((w, i): [string, number] => [w, i]),
  ["eén", 1],
]);
const NUMBER_WORD = new RegExp(`(?<![\\p{L}])(${[...WORD_VALUES.keys()].join("|")})(?![\\p{L}])`, "giu");

/** Every number the text may contain, under the Dutch and the English convention, plus scaled ones and plain digit runs. */
export function numbersIn(text: string): number[] {
  const found = new Set<number>();
  for (const m of text.matchAll(TOKEN)) {
    const before = m.index > 0 ? text.charAt(m.index - 1) : "";
    const negative = m[1] !== undefined && !SIGN_BLOCKER.test(before);
    for (const n of readings(m[2] ?? "")) {
      const signed = negative ? -n : n;
      found.add(signed);
      if (m[3] !== undefined) found.add(signed * scaleOf(m[3]));
    }
  }
  for (const m of text.matchAll(/\d+/g)) found.add(Number(m[0]));
  for (const m of text.matchAll(NUMBER_WORD)) found.add(WORD_VALUES.get((m[1] ?? "").toLowerCase()) ?? 0);
  return [...found];
}

export function valueInNumbers(numbers: readonly number[], spec: ValueSpec): boolean {
  const tolerance = spec.tolerance ?? 1e-9 * Math.max(1, Math.abs(spec.value));
  return numbers.some((n) => Math.abs(n - spec.value) <= tolerance + 1e-12);
}

export function valueMatches(text: string, spec: ValueSpec): boolean {
  return valueInNumbers(numbersIn(text), spec);
}

// --- ids ------------------------------------------------------------------------------------------------------------

/** `/pattern/flags` as a RegExp (without g and y), null for a plain id; throws when it does not compile. */
export function parseIdPattern(id: string): RegExp | null {
  const m = /^\/(.+)\/([a-z]*)$/s.exec(id);
  if (!m) return null;
  return new RegExp(m[1] ?? "", (m[2] ?? "").replace(/[gy]/g, ""));
}

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

export function idMatches(text: string, id: string): boolean {
  let re: RegExp | null = null;
  try {
    re = parseIdPattern(id);
  } catch {
    return false;
  }
  return re ? re.test(text) : collapse(text).includes(collapse(id));
}

// --- follow ---------------------------------------------------------------------------------------------------------

export function followIds(f: FollowSpec): string[] {
  return typeof f.id === "string" ? [f.id] : f.id;
}

function includesCi(haystack: string, needle: string): boolean {
  return haystack.toLowerCase().includes(needle.toLowerCase());
}

/** One pass over the trace: a `to` call carrying an id that an earlier result already showed. */
export function gradeFollow(f: FollowSpec, trace: readonly TraceEvent[]): { followed: boolean; called: boolean } {
  const ids = followIds(f);
  const seen = new Set<string>();
  let followed = false;
  let called = false;
  for (const e of trace) {
    if (e.kind === "result") {
      for (const id of ids) if (includesCi(e.text, id)) seen.add(id);
    } else if (f.to.includes(e.tool)) {
      called = true;
      if (ids.some((id) => seen.has(id) && includesCi(e.input, id))) followed = true;
    }
  }
  return { followed, called };
}

// --- run ------------------------------------------------------------------------------------------------------------

function verdictOf(i: GradeInput, ok: boolean, parts: { idsOk: boolean; hasValues: boolean }): Verdict {
  if (i.einde !== "klaar" || i.resultError || i.answer.trim() === "") return "not-finished";
  if (ok) return "correct";
  const noDigit = !/\d/.test(i.answer);
  return noDigit && (parts.hasValues || !parts.idsOk) ? "no-value" : "wrong";
}

export function gradeRun(i: GradeInput): Grade {
  const { ids = [], values = [], follow } = i.expect;
  const numbers = numbersIn(i.answer);
  const idsOk = ids.length === 0 || ids.some((id) => idMatches(i.answer, id));
  const valuesOk = values.every((v) => valueInNumbers(numbers, v));
  const toolsOk = i.expect.tools.some((t) => i.calledTools.includes(t));
  const fg = follow ? gradeFollow(follow, i.trace) : null;
  const followOk = fg ? fg.followed : null;
  const ok = idsOk && valuesOk && toolsOk; // following is reported on its own, it does not decide the verdict
  const verdict = verdictOf(i, ok, { idsOk, hasValues: values.length > 0 });
  return { idsOk, valuesOk, toolsOk, followOk, followCalled: fg?.called ?? false, verdict };
}
