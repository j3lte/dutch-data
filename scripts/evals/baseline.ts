// Pure: turns finished eval reports (one per model) into the committed baseline (evals/baseline.json).
import { failed, summarise, type EvalResult } from "./score.ts";
import { ID_PREFIX, type LoadedSets, type RoutingCase, type TriggerCase } from "./sets.ts";

export interface ReportMeta {
  date: string;
  model: string;
  pluginVersion: string;
  runs: number;
  concurrency?: number;
  claudeVersion: string;
  argv?: string[];
}

export interface EvalReport {
  meta: ReportMeta;
  results: EvalResult[];
}

export interface TriggerStat {
  raak: number;
  gemist: number;
  vals: number;
  fout: number;
  rate: number | null;
}

export interface BijnaStat {
  runs: number;
  fileSkillLoaded: number;
  expectedLoaded: number;
}

export interface RoutingStat {
  goed: number;
  fout: number;
  geen: number;
  skillsOk: number;
  accuracy: number | null;
}

export interface ModelBaseline {
  runs: number;
  failed: number;
  triggers: Record<string, TriggerStat>;
  bijna: Record<string, BijnaStat>;
  routing: Record<string, RoutingStat>;
  perCase: Record<string, [number, number]>;
}

export interface Baseline {
  created: string;
  pluginVersion: string;
  claudeVersion: string;
  runsPerCase: number;
  cases: { triggers: number; routing: number };
  models: Record<string, ModelBaseline>;
}

type Sets = Pick<LoadedSets, "triggers" | "routing">;

const FILE_FOR_PREFIX: ReadonlyMap<string, string> = new Map(Object.entries(ID_PREFIX).map(([skill, prefix]) => [prefix, skill]));
const TOTAL = "totaal";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function ratio(part: number, whole: number): number | null {
  return whole === 0 ? null : round2(part / whole);
}

/** The skill whose trigger file a case id belongs to: `cbs-bijna-02` -> cbs-data. */
export function fileSkillOf(id: string): string | undefined {
  return FILE_FOR_PREFIX.get(id.split("-")[0] ?? "");
}

function buildTriggers(rows: ReturnType<typeof summarise>["skills"]): Record<string, TriggerStat> {
  return Object.fromEntries(
    rows.map((r) => [r.skill, { raak: r.raak, gemist: r.gemist, vals: r.vals, fout: r.fout, rate: ratio(r.raak, r.raak + r.gemist) }]),
  );
}

function buildRouting(rows: ReturnType<typeof summarise>["routing"]): Record<string, RoutingStat> {
  const out: Record<string, RoutingStat> = {};
  for (const r of rows) {
    const n = r.goed + r.fout + r.geen;
    if (n === 0 && r.family !== TOTAL) continue;
    out[r.family] = { goed: r.goed, fout: r.fout, geen: r.geen, skillsOk: r.skillsOk, accuracy: ratio(r.goed, n) };
  }
  return out;
}

function buildBijna(results: readonly EvalResult[], cases: ReadonlyMap<string, TriggerCase>): Record<string, BijnaStat> {
  const out = new Map<string, BijnaStat>();
  for (const r of results) {
    const c = r.set === "triggers" ? cases.get(r.id) : undefined;
    const file = c?.soort === "bijna" ? fileSkillOf(c.id) : undefined;
    if (!c || file === undefined || failed(r)) continue;
    const stat = out.get(file) ?? { runs: 0, fileSkillLoaded: 0, expectedLoaded: 0 };
    stat.runs++;
    if (r.skills.includes(file)) stat.fileSkillLoaded++;
    if (c.verwacht !== null && r.skills.includes(c.verwacht)) stat.expectedLoaded++;
    out.set(file, stat);
  }
  return Object.fromEntries([...out].sort(([a], [b]) => a.localeCompare(b)));
}

function triggerOk(r: EvalResult, c: TriggerCase): boolean {
  if (c.soort === "bijna") {
    const file = fileSkillOf(c.id);
    return file === undefined || !r.skills.includes(file);
  }
  return c.verwacht !== null && r.skills.includes(c.verwacht);
}

function routingOk(r: EvalResult, c: RoutingCase): boolean {
  return r.eersteTool !== null && c.eerste_tool.includes(r.eersteTool);
}

function isOk(r: EvalResult, triggers: ReadonlyMap<string, TriggerCase>, routing: ReadonlyMap<string, RoutingCase>): boolean {
  const t = r.set === "triggers" ? triggers.get(r.id) : undefined;
  if (t) return triggerOk(r, t);
  const g = r.set === "routing" ? routing.get(r.id) : undefined;
  return g !== undefined && routingOk(r, g);
}

function buildPerCase(
  results: readonly EvalResult[],
  triggers: ReadonlyMap<string, TriggerCase>,
  routing: ReadonlyMap<string, RoutingCase>,
): Record<string, [number, number]> {
  const out = new Map<string, [number, number]>();
  for (const r of results) {
    const known = r.set === "triggers" ? triggers.has(r.id) : routing.has(r.id);
    if (!known) continue;
    const counts = out.get(r.id) ?? [0, 0];
    counts[1]++;
    if (!failed(r) && isOk(r, triggers, routing)) counts[0]++;
    out.set(r.id, counts);
  }
  return Object.fromEntries([...out].sort(([a], [b]) => a.localeCompare(b)));
}

function buildModel(results: readonly EvalResult[], sets: Sets, skills: readonly string[]): ModelBaseline {
  const triggerCases = [...sets.triggers.values()].flat();
  const summary = summarise(results, triggerCases, sets.routing, skills);
  const triggers = new Map(triggerCases.map((c) => [c.id, c]));
  const routing = new Map(sets.routing.map((c) => [c.id, c]));
  return {
    runs: summary.totals.runs,
    failed: summary.totals.fout,
    triggers: buildTriggers(summary.skills),
    bijna: buildBijna(results, triggers),
    routing: buildRouting(summary.routing),
    perCase: buildPerCase(results, triggers, routing),
  };
}

function checkReports(reports: readonly EvalReport[]): void {
  const first = reports[0];
  if (!first) throw new Error("no reports given");
  const models = new Set<string>();
  for (const r of reports) {
    if (models.has(r.meta.model)) throw new Error(`two reports for the same model: ${r.meta.model}`);
    models.add(r.meta.model);
    if (r.meta.runs !== first.meta.runs) {
      throw new Error(`reports disagree on runs: ${first.meta.model} has ${first.meta.runs}, ${r.meta.model} has ${r.meta.runs}`);
    }
  }
}

/** Baseline from one report per model; throws on a repeated model or differing `runs`. Metadata comes from the newest report. */
export function buildBaseline(reports: readonly EvalReport[], sets: Sets): Baseline {
  checkReports(reports);
  const newest = [...reports].sort((a, b) => Date.parse(b.meta.date) - Date.parse(a.meta.date))[0];
  if (!newest) throw new Error("no reports given");
  const skills = [...new Set([...Object.keys(ID_PREFIX), ...sets.triggers.keys()])].sort();
  const models = [...reports].sort((a, b) => a.meta.model.localeCompare(b.meta.model));
  return {
    created: new Date(newest.meta.date).toISOString(),
    pluginVersion: newest.meta.pluginVersion,
    claudeVersion: newest.meta.claudeVersion,
    runsPerCase: newest.meta.runs,
    cases: { triggers: [...sets.triggers.values()].flat().length, routing: sets.routing.length },
    models: Object.fromEntries(models.map((r) => [r.meta.model, buildModel(r.results, sets, skills)])),
  };
}

