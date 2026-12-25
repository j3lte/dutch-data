// Task set (evals/tasks.json): types, validation (pure, returns error strings) and loading.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseIdPattern, type Expect, type ValueSpec } from "./grade.ts";
import {
  allQuotedPhrases,
  checkKeys,
  checkVraag,
  copyViolations,
  isObject,
  isStringArray,
  pluginSkillNames,
  readJson,
  registrySourceIds,
  registryToolNames,
  validateUnique,
  whereOf,
  type Json,
} from "./sets.ts";

export interface TaskCase {
  id: string;
  vraag: string;
  skills: string[];
  expect: Expect;
  check: string[][];
  checkValues?: ValueSpec[];
}

const TASK_ID = /^task-(cbs|politie|tk|rs|wet|rws|ndw|knmi|tn|rf|woo|duo|rivm|kies|rdw|pdok|lucht|bm|raad|alg|rce|roo|cbg|ow|bod|ovh|mix)-\d{2}$/;
const REQUIRED = ["id", "vraag", "skills", "expect", "check"];
const EXPECT_KEYS = ["ids", "values", "tools", "follow"];
const PRIVATE = /\/Users\/|session_|[^\s@]+@[^\s@]+\.[^\s@]+/;

function nonEmptyStrings(v: unknown): v is string[] {
  return isStringArray(v) && v.length > 0 && v.every((s) => s !== "");
}

function checkShape(where: string, c: Json): string[] {
  const extra = Object.keys(c).filter((k) => ![...REQUIRED, "checkValues"].includes(k));
  const missing = REQUIRED.filter((k) => !(k in c));
  if (extra.length === 0 && missing.length === 0) return [];
  return [`${where}: keys must be ${REQUIRED.join(", ")} and optional checkValues (got ${Object.keys(c).join(", ")})`];
}

function checkPatterns(where: string, ids: string[]): string[] {
  const out: string[] = [];
  for (const id of ids) {
    try {
      parseIdPattern(id);
    } catch {
      out.push(`${where}: id pattern ${id} does not compile`);
    }
  }
  return out;
}

export function checkValueSpecs(where: string, label: string, v: unknown): string[] {
  if (!Array.isArray(v)) return [`${where}: ${label} must be an array`];
  const out: string[] = [];
  for (const s of v) {
    if (!isObject(s) || typeof s["value"] !== "number" || !Number.isFinite(s["value"])) {
      out.push(`${where}: ${label} items need a finite number value`);
      continue;
    }
    const keys = Object.keys(s).filter((k) => k !== "value" && k !== "tolerance");
    const tol = s["tolerance"];
    if (keys.length > 0) out.push(`${where}: ${label} item has unknown keys ${keys.join(", ")}`);
    if (tol !== undefined && (typeof tol !== "number" || !(tol >= 0))) out.push(`${where}: ${label} tolerance must be a number >= 0`);
  }
  return out;
}

function checkFollow(where: string, f: unknown, tools: ReadonlySet<string>): string[] {
  if (!isObject(f)) return [`${where}: follow must be an object`];
  const out = checkKeys(`${where} follow`, f, ["to", "id"]);
  if (out.length > 0) return out;
  const to = f["to"];
  const id = f["id"];
  if (!nonEmptyStrings(to)) out.push(`${where}: follow.to must be a non-empty array of tools`);
  else for (const t of to) if (!tools.has(t)) out.push(`${where}: unknown tool ${t} in follow.to`);
  if (!(typeof id === "string" && id !== "") && !nonEmptyStrings(id)) out.push(`${where}: follow.id must be a non-empty string or array of them`);
  return out;
}

function checkExpectLists(where: string, e: Json, tools: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const t = e["tools"];
  if (!nonEmptyStrings(t)) out.push(`${where}: expect.tools must be a non-empty array`);
  else for (const name of t) if (!tools.has(name)) out.push(`${where}: unknown tool ${name}`);
  const ids = e["ids"];
  if (ids !== undefined) {
    if (!nonEmptyStrings(ids)) out.push(`${where}: expect.ids must be an array of non-empty strings`);
    else out.push(...checkPatterns(where, ids));
  }
  if (e["values"] !== undefined) out.push(...checkValueSpecs(where, "expect.values", e["values"]));
  return out;
}

function checkExpect(where: string, e: unknown, tools: ReadonlySet<string>): string[] {
  if (!isObject(e)) return [`${where}: expect must be an object`];
  const extra = Object.keys(e).filter((k) => !EXPECT_KEYS.includes(k));
  if (extra.length > 0) return [`${where}: expect has unknown keys ${extra.join(", ")}`];
  const out = checkExpectLists(where, e, tools);
  const n = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
  if (n(e["ids"]) + n(e["values"]) === 0) out.push(`${where}: expect needs at least one id or value`);
  if (e["follow"] !== undefined) out.push(...checkFollow(where, e["follow"], tools));
  return out;
}

/** What a `check` argv may start with: a source id, or a top-level CLI command that is no source (`map`). */
function checkCommands(): ReadonlySet<string> {
  return new Set([...registrySourceIds(), "map"]);
}

function checkCheck(where: string, check: unknown, sourceIds: ReadonlySet<string>): string[] {
  if (!Array.isArray(check) || check.length === 0) return [`${where}: check must be a non-empty array of argv arrays`];
  const out: string[] = [];
  for (const argv of check) {
    if (!nonEmptyStrings(argv)) out.push(`${where}: each check item must be a non-empty array of non-empty strings`);
    else if (!sourceIds.has(argv[0] ?? "")) out.push(`${where}: check starts with unknown source ${argv[0]}`);
    else if (argv.some((a) => PRIVATE.test(a))) out.push(`${where}: check argv holds a local path, session id or e-mail address`);
  }
  return out;
}

function checkSemantics(where: string, c: Json, known: ReadonlySet<string>, tools: ReadonlySet<string>, sources: ReadonlySet<string>): string[] {
  const out: string[] = [];
  if (typeof c["id"] !== "string" || !TASK_ID.test(c["id"])) out.push(`${where}: id must match ${TASK_ID.source}`);
  const skills = c["skills"];
  if (!nonEmptyStrings(skills)) out.push(`${where}: skills must be a non-empty array of plugin skills`);
  else for (const s of skills) if (!known.has(s)) out.push(`${where}: unknown skill ${s}`);
  if (typeof c["vraag"] === "string" && PRIVATE.test(c["vraag"])) out.push(`${where}: vraag holds a local path, session id or e-mail address`);
  if (c["checkValues"] !== undefined) out.push(...checkValueSpecs(where, "checkValues", c["checkValues"]));
  return [...out, ...checkExpect(where, c["expect"], tools), ...checkCheck(where, c["check"], sources)];
}

function checkTask(i: number, c: unknown, known: ReadonlySet<string>, tools: ReadonlySet<string>, sources: ReadonlySet<string>): string[] {
  if (!isObject(c)) return [`#${i}: not an object`];
  const where = whereOf(i, c);
  const shape = checkShape(where, c);
  if (shape.length > 0) return shape;
  return [...checkVraag(where, c["vraag"]), ...checkSemantics(where, c, known, tools, sources)];
}

/** Errors for the contents of `evals/tasks.json`. */
export function validateTasks(
  data: unknown,
  known: ReadonlySet<string>,
  tools: ReadonlySet<string>,
  sources: ReadonlySet<string>,
): string[] {
  if (!Array.isArray(data)) return ["tasks: file must contain an array"];
  return data.flatMap((c, i) => checkTask(i, c, known, tools, sources));
}

export interface LoadedTasks {
  tasks: TaskCase[];
  errors: string[];
}

type Plain = { id: string; vraag: string };

/** Duplicate errors that only appear once the tasks join the other sets. */
function newDuplicates(others: readonly Plain[], tasks: readonly Plain[]): string[] {
  const before = new Set(validateUnique(others));
  return validateUnique([...others, ...tasks]).filter((e) => !before.has(e));
}

/** Loads and validates evals/tasks.json against the other sets' ids and questions. A missing file means no tasks. */
export function loadTasks(root: string, others: readonly Plain[]): LoadedTasks {
  const file = join(root, "evals", "tasks.json");
  if (!existsSync(file)) return { tasks: [], errors: [] };
  const { data, error } = readJson(file);
  if (error) return { tasks: [], errors: [error] };
  const known = pluginSkillNames(root);
  const problems = validateTasks(data, known, registryToolNames(), checkCommands());
  const errors = problems.map((p) => `evals/tasks.json: ${p}`);
  if (problems.length > 0) return { tasks: [], errors };
  const tasks = data as TaskCase[];
  errors.push(...newDuplicates(others, tasks));
  for (const v of copyViolations(tasks, allQuotedPhrases(root, known))) {
    errors.push(`${v.id}: copies a quoted phrase from a skill description: "${v.phrase}"`);
  }
  return { tasks, errors };
}
