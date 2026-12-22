/**
 * Skill evals: runs questions through real `claude -p` processes and measures which of the plugin's skills get loaded
 * and which dutch-data tool is called first. Question sets: evals/triggers/<skill>.json and evals/routing.json.
 *
 *   bun run eval:skills --dry-run --limit 5       show the selected cases and the exact claude argv, start nothing
 *   bun run eval:skills --set triggers --skill wetten --runs 2
 *   bun run eval:skills --resume .claude/docs/evals/<report>.json
 *
 * Flags: --model, --set triggers|routing|all|tasks (task mode: see evals/README.md), --arm mcp|skill, --skill, --ids a,b, --limit N, --runs N, --concurrency N,
 * --timeout <seconds>, --resume <report.json>, --dry-run, --out <dir>, --transcripts (raw stream-json per run). Stops on the first polluted run (isolation
 * problem, exit 1), when claude does not start (exit 1) and on a usage or rate limit (exit 2); what finished is
 * still written.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { claudeArgs, runCase } from "./evals/claude.ts";
import { LIMIT_TEXT } from "./evals/limit.ts";
import { runTasksMode } from "./evals/task-run.ts";
import type { Arm } from "./evals/task-score.ts";
import { checkIsolation } from "./evals/isolation.ts";
import {
  renderMarkdown,
  summarise,
  uncoveredTools,
  unreachedTools,
  type EvalResult,
} from "./evals/score.ts";
import { loadSets, pluginSkillNames, registryToolNames, type LoadedSets } from "./evals/sets.ts";
import { parseTranscript } from "./evals/transcript.ts";

const root = join(import.meta.dirname, "..");
const DEFAULT_MODEL = "claude-haiku-5-5";

export interface CliOptions {
  model: string;
  set: "triggers" | "routing" | "all" | "tasks";
  /** Task mode only: run one arm (default both). */
  arm?: Arm;
  skill: string | null;
  ids: string[] | null;
  limit: number | null;
  runs: number;
  concurrency: number;
  timeoutSeconds: number;
  resume: string | null;
  dryRun: boolean;
  out: string;
  transcripts: boolean;
}

export interface Job {
  set: "triggers" | "routing";
  id: string;
  vraag: string;
  run: number;
}

// --- arguments ------------------------------------------------------------------------------------------------------

function positiveInt(name: string, raw: string | undefined, fallback: number | null): number | null {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer`);
  return n;
}

const SETS = ["triggers", "routing", "all", "tasks"] as const;

function parseSet(raw: string | undefined): CliOptions["set"] {
  const set = raw ?? "all";
  const found = SETS.find((s) => s === set);
  if (found === undefined) throw new Error("--set must be triggers, routing, all or tasks");
  return found;
}

function parseArm(raw: string | undefined): Arm | undefined {
  if (raw !== undefined && raw !== "mcp" && raw !== "skill") throw new Error("--arm must be mcp or skill");
  return raw;
}

function parseIds(raw: string | undefined): string[] | null {
  return raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : null;
}

export function parseCli(argv: readonly string[]): CliOptions {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    options: {
      model: { type: "string" },
      set: { type: "string" },
      skill: { type: "string" },
      ids: { type: "string" },
      limit: { type: "string" },
      runs: { type: "string" },
      concurrency: { type: "string" },
      timeout: { type: "string" },
      resume: { type: "string" },
      "dry-run": { type: "boolean" },
      out: { type: "string" },
      transcripts: { type: "boolean" },
      arm: { type: "string" },
    },
  });
  const set = parseSet(values.set);
  const arm = parseArm(values.arm);
  const defaultTimeout = set === "tasks" ? 300 : 120;
  const o: CliOptions = {
    model: values.model ?? DEFAULT_MODEL,
    set,
    skill: values.skill ?? null,
    ids: parseIds(values.ids),
    limit: positiveInt("limit", values.limit, null),
    runs: positiveInt("runs", values.runs, 1) ?? 1,
    concurrency: positiveInt("concurrency", values.concurrency, 3) ?? 3,
    timeoutSeconds: positiveInt("timeout", values.timeout, defaultTimeout) ?? defaultTimeout,
    resume: values.resume ?? null,
    dryRun: values["dry-run"] === true,
    out: values.out ?? ".claude/docs/evals",
    transcripts: values.transcripts === true,
  };
  if (arm !== undefined) o.arm = arm;
  return o;
}

// --- case selection -------------------------------------------------------------------------------------------------

type BaseJob = Omit<Job, "run">;

export function selectCases(sets: LoadedSets, o: CliOptions): BaseJob[] {
  const out: BaseJob[] = [];
  if (o.set === "tasks") return out;
  if (o.set !== "routing") {
    for (const [skill, cases] of sets.triggers) {
      if (o.skill !== null && o.skill !== skill) continue;
      for (const c of cases) out.push({ set: "triggers", id: c.id, vraag: c.vraag });
    }
  }
  if (o.set !== "triggers") {
    for (const c of sets.routing) {
      if (o.skill !== null && !c.skills.includes(o.skill)) continue;
      out.push({ set: "routing", id: c.id, vraag: c.vraag });
    }
  }
  const wanted = o.ids ? new Set(o.ids) : null;
  const filtered = wanted ? out.filter((c) => wanted.has(c.id)) : out;
  return o.limit === null ? filtered : filtered.slice(0, o.limit);
}

export function expandRuns(cases: readonly BaseJob[], runs: number, done: ReadonlySet<string>): Job[] {
  const jobs: Job[] = [];
  for (const c of cases) {
    for (let run = 1; run <= runs; run++) if (!done.has(`${c.id}#${run}`)) jobs.push({ ...c, run });
  }
  return jobs;
}

// --- running --------------------------------------------------------------------------------------------------------

interface Context {
  opts: CliOptions;
  pluginSkills: ReadonlySet<string>;
  personalSkills: ReadonlySet<string>;
  stop: StopState;
  transcriptDir: string | null;
  /** Runs in a row without an init message (claude did not start). */
  noInit: number;
}

export type StopKind = "isolation" | "limit" | "start" | "crash";

export interface StopState {
  reason: string | null;
  kind: StopKind | null;
  problems: string[];
}

const NO_INIT_LIMIT = 2;

function dirNames(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

function personalSkillNames(): Set<string> {
  return new Set([...dirNames(join(homedir(), ".claude", "skills")), ...dirNames(join(root, ".claude", "skills"))]);
}

function stopRun(ctx: Context, kind: StopKind, reason: string, problems: string[] = []): void {
  if (ctx.stop.reason !== null) return;
  ctx.stop.reason = reason;
  ctx.stop.kind = kind;
  ctx.stop.problems.push(...problems);
}

function trackStart(ctx: Context, job: Job, started: boolean, stderr: string): void {
  ctx.noInit = started ? 0 : ctx.noInit + 1;
  if (ctx.noInit >= NO_INIT_LIMIT) stopRun(ctx, "start", `claude did not start (${job.id}): ${stderr.trim().slice(0, 500) || "no stderr"}`);
}

function saveTranscript(ctx: Context, job: Job, lines: readonly string[]): void {
  if (ctx.transcriptDir === null) return;
  mkdirSync(ctx.transcriptDir, { recursive: true });
  writeFileSync(join(ctx.transcriptDir, `${job.id}-${job.run}.jsonl`), `${lines.join("\n")}\n`);
}

async function runJob(job: Job, ctx: Context): Promise<EvalResult | null> {
  const outcome = await runCase({
    vraag: job.vraag,
    model: ctx.opts.model,
    pluginDir: root,
    timeoutMs: ctx.opts.timeoutSeconds * 1000,
  });
  saveTranscript(ctx, job, outcome.lines);
  const t = parseTranscript(outcome.lines, ctx.pluginSkills);
  trackStart(ctx, job, t.init !== null, outcome.stderr);
  const problems = checkIsolation(t, { pluginSkills: ctx.pluginSkills, personalSkills: ctx.personalSkills });
  if (outcome.upstreamFiles.length > 0) problems.push(`tool reached upstream: cache files ${outcome.upstreamFiles.join(", ")}`);
  if (problems.length > 0 && t.init !== null) {
    stopRun(ctx, "isolation", `isolation problem on ${job.id}`, problems.map((p) => `${job.id}: ${p}`));
    return null;
  }
  if (t.rateLimited || (t.result?.isError && LIMIT_TEXT.test(t.result.text))) {
    stopRun(ctx, "limit", `usage or rate limit hit on ${job.id}: ${t.result?.text.slice(0, 200) ?? "rate_limit_event"}`);
    return null;
  }
  const fout = outcome.einde === "fout" ? outcome.stderr.slice(0, 500) || problems.join("; ") || "no result" : undefined;
  return {
    set: job.set,
    id: job.id,
    run: job.run,
    model: ctx.opts.model,
    skills: t.skills,
    eersteTool: t.eersteTool,
    andereTools: t.andereTools,
    einde: outcome.einde,
    ms: outcome.ms,
    ...(fout === undefined ? {} : { fout }),
  };
}

/** `work` that never rejects: a crash in one run stops the session, so the finished runs are still written. */
export function guarded<T, J>(work: (job: J) => Promise<T | null>, onCrash: (reason: string) => void): (job: J) => Promise<T | null> {
  return async (job) => {
    try {
      return await work(job);
    } catch (e) {
      onCrash(`the runner crashed: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  };
}

/** Runs the jobs with at most `concurrency` in flight; stops taking new jobs once `ctx.stop.reason` is set. */
export async function runPool<T, J = Job>(
  jobs: readonly J[],
  concurrency: number,
  work: (job: J) => Promise<T | null>,
  stopped: () => boolean,
): Promise<T[]> {
  const results: T[] = [];
  let next = 0;
  async function lane(): Promise<void> {
    while (!stopped()) {
      const job = jobs[next++];
      if (!job) return;
      const r = await work(job);
      if (r !== null) results.push(r);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, lane));
  return results;
}

// --- reports --------------------------------------------------------------------------------------------------------

function claudeVersion(): string {
  const r = spawnSync("claude", ["--version"], { encoding: "utf8" });
  return (r.stdout || r.stderr || "unknown").trim();
}

function packageVersion(): string {
  return (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
}

export interface Report {
  meta?: { model?: string; runs?: number };
  results?: EvalResult[];
}

/** The results of an earlier report worth keeping: same model, and ids that still exist in the sets. */
export function carryOver(report: Report, model: string, knownIds: ReadonlySet<string>): EvalResult[] {
  if (!report.meta?.model || !report.results) throw new Error("--resume: not an eval report (no meta.model or results)");
  if (report.meta.model !== model) {
    throw new Error(`--resume: the report was made with model ${report.meta.model}, not ${model}; pass --model ${report.meta.model}`);
  }
  return report.results.filter((r) => knownIds.has(r.id));
}

function loadResumed(file: string | null, model: string, sets: LoadedSets): EvalResult[] {
  if (file === null) return [];
  const report = JSON.parse(readFileSync(resolve(file), "utf8")) as Report;
  const ids = new Set([...[...sets.triggers.values()].flat().map((c) => c.id), ...sets.routing.map((c) => c.id)]);
  return carryOver(report, model, ids);
}

function reportBase(o: CliOptions, stamp: string): string {
  return join(resolve(root, o.out), `${stamp}-${o.model}`);
}

function writeReports(o: CliOptions, results: EvalResult[], sets: LoadedSets, skills: string[], stamp: string): string {
  const base = reportBase(o, stamp);
  mkdirSync(resolve(root, o.out), { recursive: true });
  const triggerCases = [...sets.triggers.values()].flat();
  const summary = summarise(results, triggerCases, sets.routing, skills);
  const md = [renderMarkdown(summary), coverageNotes(results, sets, o)].join("\n");
  const meta = {
    date: new Date().toISOString(),
    model: o.model,
    pluginVersion: packageVersion(),
    runs: o.runs,
    concurrency: o.concurrency,
    claudeVersion: claudeVersion(),
    argv: ["claude", ...claudeArgs(o.model, root)],
  };
  writeFileSync(`${base}.json`, `${JSON.stringify({ meta, results }, null, 2)}\n`);
  writeFileSync(`${base}.md`, md);
  console.log(md);
  return base;
}

/** True when the selection is the whole routing set (no --skill, --ids or --limit; routing not excluded). */
export function wholeRoutingSet(o: CliOptions): boolean {
  return o.set !== "triggers" && o.skill === null && o.ids === null && o.limit === null;
}

function coverageNotes(results: readonly EvalResult[], sets: LoadedSets, o: CliOptions): string {
  if (sets.routing.length === 0 || o.set === "triggers") return "";
  if (!wholeRoutingSet(o)) return "Tool coverage lists skipped: partial run (--skill, --ids or --limit).\n";
  const registry = registryToolNames();
  return [
    `Tools in no routing case: ${uncoveredTools(registry, sets.routing).join(", ") || "none"}`,
    `Tools never seen first: ${unreachedTools(registry, results).join(", ") || "none"}`,
    "",
  ].join("\n");
}

/** The command that continues a stopped run: the original args without an old --resume, plus the new one. */
export function resumeCommand(args: readonly string[], file: string): string {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--resume") i++;
    else if (!a.startsWith("--resume=")) kept.push(a);
  }
  return ["bun run eval:skills", ...kept, "--resume", file].join(" ");
}

// --- main -----------------------------------------------------------------------------------------------------------

function printDryRun(o: CliOptions, jobs: readonly Job[]): void {
  if (jobs.length === 0) console.log("no cases selected (no set files under evals/, or the filters match nothing)");
  for (const j of jobs) console.log(`${j.set}\t${j.id}\trun ${j.run}\t${j.vraag}`);
  console.log(`argv: claude ${claudeArgs(o.model, root).map((a) => JSON.stringify(a)).join(" ")}  (question on stdin)`);
}

const EXIT_FOR: Record<StopKind, number> = { isolation: 1, start: 1, limit: 2, crash: 1 };
/** Stops after which the finished runs are good and the session can go on. */
const RESUMABLE: ReadonlySet<StopKind> = new Set(["limit", "crash"]);

async function execute(o: CliOptions, jobs: Job[], sets: LoadedSets, carried: EvalResult[]): Promise<number> {
  const pluginSkills = pluginSkillNames(root);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const ctx: Context = {
    opts: o,
    pluginSkills,
    personalSkills: personalSkillNames(),
    stop: { reason: null, kind: null, problems: [] },
    transcriptDir: o.transcripts ? reportBase(o, stamp) : null,
    noInit: 0,
  };
  const fresh = await runPool(jobs, o.concurrency, guarded((j: Job) => runJob(j, ctx), (reason) => stopRun(ctx, "crash", reason)), () => ctx.stop.reason !== null);
  const file = `${writeReports(o, [...carried, ...fresh], sets, [...pluginSkills].sort(), stamp)}.json`;
  console.error(`wrote ${file} and .md`);
  if (ctx.stop.kind === null) return 0;
  console.error(`STOPPED: ${ctx.stop.reason}`);
  for (const p of ctx.stop.problems) console.error(`  ${p}`);
  if (RESUMABLE.has(ctx.stop.kind)) console.error(`continue with: ${resumeCommand(process.argv.slice(2), file)}`);
  return EXIT_FOR[ctx.stop.kind];
}

async function main(): Promise<number> {
  const o = parseCli(process.argv.slice(2));
  const sets = loadSets(root);
  if (sets.errors.length > 0) {
    for (const e of sets.errors) console.error(e);
    return 1;
  }
  if (o.set === "tasks") {
    const deps = { root, runPool, guarded, resumeCommand, personalSkills: personalSkillNames, claudeVersion, packageVersion };
    return runTasksMode(o, sets, deps, process.argv.slice(2));
  }
  const carried = loadResumed(o.resume, o.model, sets);
  const done = new Set(carried.map((r) => `${r.id}#${r.run}`));
  const jobs = expandRuns(selectCases(sets, o), o.runs, done);
  if (o.dryRun || jobs.length === 0) {
    printDryRun(o, jobs);
    return 0;
  }
  return execute(o, jobs, sets, carried);
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : e);
      process.exit(1);
    },
  );
}
