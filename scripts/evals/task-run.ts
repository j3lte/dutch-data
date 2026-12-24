// Task mode of the eval runner: selects tasks, runs them through real `claude -p` (both arms), grades, writes reports.
// eval-skills.ts dispatches here and hands over the shared pieces (pool, resume command) so there is no import cycle.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "../../src/core/config.ts";
import type { CliOptions, StopKind, StopState } from "../eval-skills.ts";
import { mcpConfigJson, runCase, taskArgs } from "./claude.ts";
import { gradeRun } from "./grade.ts";
import { checkIsolation, checkMcpArmIsolation, checkToolNames } from "./isolation.ts";
import { lockedReason } from "./keys.ts";
import { LIMIT_TEXT } from "./limit.ts";
import { pluginSkillNames, type LoadedSets } from "./sets.ts";
import { ARMS, renderTaskMarkdown, summariseTasks, type Arm, type TaskResult } from "./task-score.ts";
import { parseTaskTranscript } from "./task-transcript.ts";
import { loadTasks, type TaskCase } from "./tasks.ts";
import { parseTranscript } from "./transcript.ts";

export interface TaskJob {
  id: string;
  vraag: string;
  arm: Arm;
  run: number;
}

export interface TaskDeps {
  root: string;
  runPool: <T>(jobs: readonly TaskJob[], concurrency: number, work: (job: TaskJob) => Promise<T | null>, stopped: () => boolean) => Promise<T[]>;
  guarded: <T>(work: (job: TaskJob) => Promise<T | null>, onCrash: (reason: string) => void) => (job: TaskJob) => Promise<T | null>;
  resumeCommand: (args: readonly string[], file: string) => string;
  personalSkills: () => Set<string>;
  claudeVersion: () => string;
  packageVersion: () => string;
}

export interface TaskReport {
  meta?: { model?: string; runs?: number; set?: string };
  results?: TaskResult[];
}

const NO_INIT_LIMIT = 2;
const EXIT_FOR: Record<StopKind, number> = { isolation: 1, start: 1, limit: 2, crash: 1 };

// --- selection ------------------------------------------------------------------------------------------------------

export function taskKey(j: { id: string; arm: string; run: number }): string {
  return `${j.id}#${j.arm}#${j.run}`;
}

export function selectTasks(tasks: readonly TaskCase[], o: CliOptions): TaskCase[] {
  const bySkill = o.skill === null ? [...tasks] : tasks.filter((t) => t.skills.includes(o.skill as string));
  const wanted = o.ids ? new Set(o.ids) : null;
  const filtered = wanted ? bySkill.filter((t) => wanted.has(t.id)) : bySkill;
  return o.limit === null ? filtered : filtered.slice(0, o.limit);
}

export function expandTaskRuns(cases: readonly TaskCase[], runs: number, arms: readonly Arm[], done: ReadonlySet<string>): TaskJob[] {
  const jobs: TaskJob[] = [];
  for (const c of cases) {
    for (let run = 1; run <= runs; run++) {
      for (const arm of arms) {
        const job = { id: c.id, vraag: c.vraag, arm, run };
        if (!done.has(taskKey(job))) jobs.push(job);
      }
    }
  }
  return jobs;
}

/** Results of an earlier task report worth keeping: same model, a tasks report, ids that still exist. */
export function carryOverTasks(report: TaskReport, model: string, knownIds: ReadonlySet<string>): TaskResult[] {
  if (!report.meta?.model || !report.results) throw new Error("--resume: not an eval report (no meta.model or results)");
  if (report.meta.set !== "tasks") throw new Error("--resume: the report is not a tasks report (meta.set must be tasks)");
  if (report.meta.model !== model) {
    throw new Error(`--resume: the report was made with model ${report.meta.model}, not ${model}; pass --model ${report.meta.model}`);
  }
  return report.results.filter((r) => knownIds.has(r.id));
}

/** The tasks that can run with the keys in this environment; each one left out is named. */
export function withoutLocked(tasks: readonly TaskCase[], env: NodeJS.ProcessEnv = process.env): TaskCase[] {
  const config = loadConfig(env);
  return tasks.filter((t) => {
    const reason = lockedReason(t.expect.tools ?? [], config);
    if (reason !== undefined) console.log(`skip ${t.id}: ${reason}`);
    return reason === undefined;
  });
}

// --- one run --------------------------------------------------------------------------------------------------------

interface Context {
  o: CliOptions;
  deps: TaskDeps;
  cases: ReadonlyMap<string, TaskCase>;
  pluginSkills: ReadonlySet<string>;
  personalSkills: ReadonlySet<string>;
  cacheDir: string;
  mcpConfig: string;
  stop: StopState;
  transcriptDir: string | null;
  noInit: number;
}

function stopRun(ctx: Context, kind: StopKind, reason: string, problems: string[] = []): void {
  if (ctx.stop.reason !== null) return;
  ctx.stop.reason = reason;
  ctx.stop.kind = kind;
  ctx.stop.problems.push(...problems);
}

function saveTranscript(ctx: Context, job: TaskJob, lines: readonly string[]): void {
  if (ctx.transcriptDir === null) return;
  mkdirSync(ctx.transcriptDir, { recursive: true });
  writeFileSync(join(ctx.transcriptDir, `${job.id}-${job.arm}-${job.run}.jsonl`), `${lines.join("\n")}\n`);
}

type Outcome = Awaited<ReturnType<typeof runCase>>;

function isolationProblems(ctx: Context, arm: Arm, t: ReturnType<typeof parseTranscript>): string[] {
  const base =
    arm === "mcp"
      ? checkMcpArmIsolation(t, { personalSkills: ctx.personalSkills })
      : checkIsolation(t, { pluginSkills: ctx.pluginSkills, personalSkills: ctx.personalSkills });
  return t.init ? [...base, ...checkToolNames(t.init)] : base;
}

/** True when the run must not count: polluted (stop, exit 1) or a limit was hit (stop, exit 2). */
function checkStop(ctx: Context, job: TaskJob, outcome: Outcome): boolean {
  const t = parseTranscript(outcome.lines, ctx.pluginSkills);
  const label = `${job.id} (${job.arm})`;
  ctx.noInit = t.init !== null ? 0 : ctx.noInit + 1;
  if (ctx.noInit >= NO_INIT_LIMIT) stopRun(ctx, "start", `claude did not start (${label}): ${outcome.stderr.trim().slice(0, 500) || "no stderr"}`);
  const problems = isolationProblems(ctx, job.arm, t);
  if (outcome.cwdFiles.length > 0) problems.push(`files left in the cwd: ${outcome.cwdFiles.join(", ")}`);
  if (problems.length > 0 && t.init !== null) {
    stopRun(ctx, "isolation", `isolation problem on ${label}`, problems.map((p) => `${label}: ${p}`));
    return true;
  }
  if (t.rateLimited || (t.result?.isError && LIMIT_TEXT.test(t.result.text))) {
    stopRun(ctx, "limit", `usage or rate limit hit on ${label}: ${t.result?.text.slice(0, 200) ?? "rate_limit_event"}`);
    return true;
  }
  return false;
}

function buildResult(ctx: Context, job: TaskJob, outcome: Outcome): TaskResult {
  const tt = parseTaskTranscript(outcome.lines, ctx.pluginSkills);
  const task = ctx.cases.get(job.id) as TaskCase;
  const grade = gradeRun({
    expect: task.expect,
    einde: outcome.einde,
    answer: tt.answer,
    resultError: tt.resultError,
    calledTools: tt.trace.flatMap((e) => (e.kind === "call" ? [e.tool] : [])),
    trace: tt.trace,
  });
  const fout = outcome.einde === "fout" ? outcome.stderr.slice(0, 500) || "no result" : undefined;
  return {
    id: job.id,
    arm: job.arm,
    run: job.run,
    model: ctx.o.model,
    einde: outcome.einde,
    ms: outcome.ms,
    calls: tt.calls,
    skills: tt.skills,
    toolCalls: tt.toolCalls,
    errorCalls: tt.errorCalls,
    raw: tt.raw,
    tokens: tt.tokens,
    costUsd: tt.costUsd,
    turns: tt.turns,
    ...grade,
    answer: tt.answer,
    ...(fout === undefined ? {} : { fout }),
  };
}

async function runTaskJob(job: TaskJob, ctx: Context): Promise<TaskResult | null> {
  const root = ctx.deps.root;
  const outcome = await runCase({
    vraag: job.vraag,
    model: ctx.o.model,
    pluginDir: root,
    timeoutMs: ctx.o.timeoutSeconds * 1000,
    args: taskArgs(ctx.o.model, root, job.arm, ctx.mcpConfig),
    stopAtTool: false,
    cacheDir: ctx.cacheDir,
  });
  saveTranscript(ctx, job, outcome.lines);
  if (checkStop(ctx, job, outcome)) return null;
  return buildResult(ctx, job, outcome);
}

// --- reports --------------------------------------------------------------------------------------------------------

function reportBase(o: CliOptions, root: string, stamp: string): string {
  return join(resolve(root, o.out), `${stamp}-${o.model}-tasks`);
}

function writeReports(ctx: Context, results: TaskResult[], stamp: string): string {
  const { o, deps } = ctx;
  const base = reportBase(o, deps.root, stamp);
  mkdirSync(resolve(deps.root, o.out), { recursive: true });
  const md = renderTaskMarkdown(summariseTasks(results, [...ctx.cases.values()]));
  const meta = {
    date: new Date().toISOString(),
    model: o.model,
    pluginVersion: deps.packageVersion(),
    runs: o.runs,
    concurrency: o.concurrency,
    claudeVersion: deps.claudeVersion(),
    set: "tasks",
    argv: { mcp: ["claude", ...taskArgs(o.model, deps.root, "mcp")], skill: ["claude", ...taskArgs(o.model, deps.root, "skill")] },
  };
  writeFileSync(`${base}.json`, `${JSON.stringify({ meta, results }, null, 2)}\n`);
  writeFileSync(`${base}.md`, md);
  console.log(md);
  return `${base}.json`;
}

// --- main -----------------------------------------------------------------------------------------------------------

function printDryRun(o: CliOptions, root: string, jobs: readonly TaskJob[]): void {
  if (jobs.length === 0) console.log("no tasks selected (evals/tasks.json is empty, or the filters match nothing)");
  for (const j of jobs) console.log(`tasks\t${j.id}\t${j.arm}\trun ${j.run}\t${j.vraag}`);
  for (const arm of ARMS) {
    console.log(`argv ${arm}: claude ${taskArgs(o.model, root, arm).map((a) => JSON.stringify(a)).join(" ")}  (question on stdin)`);
  }
}

function loadResumed(o: CliOptions, known: ReadonlySet<string>, root: string): TaskResult[] {
  if (o.resume === null) return [];
  return carryOverTasks(JSON.parse(readFileSync(resolve(root, o.resume), "utf8")) as TaskReport, o.model, known);
}

async function execute(o: CliOptions, deps: TaskDeps, cases: TaskCase[], jobs: TaskJob[], carried: TaskResult[], args: readonly string[]): Promise<number> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dirs: string[] = [];
  try {
    const cacheDir = makeDir(dirs, "dd-eval-tasks-cache-");
    const mcpConfig = join(makeDir(dirs, "dd-eval-tasks-mcp-"), "mcp.json");
    writeFileSync(mcpConfig, mcpConfigJson(deps.root));
    return await executeIn(o, deps, { cases, jobs, carried, args, stamp, cacheDir, mcpConfig });
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }
}

function makeDir(dirs: string[], prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface SessionPlan {
  cases: TaskCase[];
  jobs: TaskJob[];
  carried: TaskResult[];
  args: readonly string[];
  stamp: string;
  cacheDir: string;
  mcpConfig: string;
}

async function executeIn(o: CliOptions, deps: TaskDeps, session: SessionPlan): Promise<number> {
  const { cases, jobs, carried, args, stamp, cacheDir, mcpConfig } = session;
  const ctx: Context = {
    o,
    deps,
    cases: new Map(cases.map((c) => [c.id, c])),
    pluginSkills: pluginSkillNames(deps.root),
    personalSkills: deps.personalSkills(),
    cacheDir,
    mcpConfig,
    stop: { reason: null, kind: null, problems: [] },
    transcriptDir: o.transcripts ? reportBase(o, deps.root, stamp) : null,
    noInit: 0,
  };
  const fresh = await deps.runPool(jobs, o.concurrency, deps.guarded((j) => runTaskJob(j, ctx), (reason) => stopRun(ctx, "crash", reason)), () => ctx.stop.reason !== null);
  const file = writeReports(ctx, [...carried, ...fresh], stamp);
  console.error(`wrote ${file} and .md`);
  if (ctx.stop.kind === null) return 0;
  console.error(`STOPPED: ${ctx.stop.reason}`);
  for (const p of ctx.stop.problems) console.error(`  ${p}`);
  if (ctx.stop.kind === "limit" || ctx.stop.kind === "crash") console.error(`continue with: ${deps.resumeCommand(args, file)}`);
  return EXIT_FOR[ctx.stop.kind];
}

/** Entry from eval-skills.ts for `--set tasks`. `sets` is the already validated trigger and routing data. */
export async function runTasksMode(o: CliOptions, sets: LoadedSets, deps: TaskDeps, args: readonly string[]): Promise<number> {
  const loaded = loadTasks(deps.root, [...[...sets.triggers.values()].flat(), ...sets.routing]);
  if (loaded.errors.length > 0) {
    for (const e of loaded.errors) console.error(e);
    return 1;
  }
  const carried = loadResumed(o, new Set(loaded.tasks.map((t) => t.id)), deps.root);
  const arms: readonly Arm[] = o.arm ? [o.arm] : ARMS;
  const jobs = expandTaskRuns(withoutLocked(selectTasks(loaded.tasks, o)), o.runs, arms, new Set(carried.map(taskKey)));
  if (o.dryRun || jobs.length === 0) {
    printDryRun(o, deps.root, jobs);
    return 0;
  }
  return execute(o, deps, loaded.tasks, jobs, carried, args);
}
