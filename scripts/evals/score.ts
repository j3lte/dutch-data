// Pure scoring of eval results: per-skill trigger numbers and routing numbers, plus the markdown report.
import type { RoutingCase, TriggerCase } from "./sets.ts";

export type Einde = "tool" | "klaar" | "timeout" | "fout";

export interface EvalResult {
  set: "triggers" | "routing";
  id: string;
  run: number;
  model: string;
  skills: string[];
  eersteTool: string | null;
  andereTools: string[];
  einde: Einde;
  ms: number;
  fout?: string;
}

export interface SkillRow {
  skill: string;
  raak: number;
  gemist: number;
  vals: number;
  fout: number;
}

export interface RoutingRow {
  family: string;
  goed: number;
  fout: number;
  geen: number;
  skillsOk: number;
}

export interface Summary {
  skills: SkillRow[];
  routing: RoutingRow[];
  totals: { runs: number; fout: number };
}

const ROUTER = "dutch-data";
export const FAMILIES = ["cbs", "politie", "tk", "rechtspraak", "wetten", "rws", "ndw", "rdw", "pdok", "lucht", "knmi", "tenderned", "bekendmakingen", "raad", "algoritmes", "rijksfin", "woo", "duo", "rivm", "kiesraad", "rce", "roo", "cbg", "dso", "kadaster", "bodem", "overheid", "dutch-data"] as const;
const TOTAL = "totaal";
export const NO_EXPECTED = "(geen)";

export function failed(r: EvalResult): boolean {
  return r.einde === "fout" || r.einde === "timeout";
}

/** True when skill `s`, loaded on a case expecting `verwacht`, is a false trigger. */
function isVals(s: string, verwacht: string | null, loaded: readonly string[]): boolean {
  if (!loaded.includes(s) || verwacht === s) return false;
  if (s === ROUTER) return verwacht === null;
  return verwacht !== ROUTER;
}

function scoreOne(row: SkillRow, r: EvalResult, c: TriggerCase): void {
  if (failed(r)) return;
  const loaded = r.skills.includes(row.skill);
  if (c.verwacht === row.skill) {
    if (loaded) row.raak++;
    else row.gemist++;
  } else if (isVals(row.skill, c.verwacht, r.skills)) row.vals++;
}

export function scoreTriggers(results: readonly EvalResult[], cases: readonly TriggerCase[], skills: readonly string[]): SkillRow[] {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const rows = [...skills, NO_EXPECTED].map((skill): SkillRow => ({ skill, raak: 0, gemist: 0, vals: 0, fout: 0 }));
  const bySkill = new Map(rows.map((row) => [row.skill, row]));
  for (const r of results) {
    const c = r.set === "triggers" ? byId.get(r.id) : undefined;
    if (!c) continue;
    // a failed run says nothing about the other skills: it counts only where the case expected something
    if (failed(r)) {
      const row = bySkill.get(c.verwacht ?? NO_EXPECTED);
      if (row) row.fout++;
    } else for (const row of rows) scoreOne(row, r, c);
  }
  return rows;
}

/** Source prefix of a tool name: `tk_motions` -> tk, `dutch_data_sources` -> dutch-data. */
export function toolFamily(tool: string): string {
  if (tool.startsWith("dutch_data")) return "dutch-data";
  return tool.split("_")[0] ?? tool;
}

export function scoreRouting(results: readonly EvalResult[], cases: readonly RoutingCase[]): RoutingRow[] {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const rows = new Map<string, RoutingRow>([...FAMILIES, TOTAL].map((f) => [f, { family: f, goed: 0, fout: 0, geen: 0, skillsOk: 0 }]));
  for (const r of results) {
    const c = r.set === "routing" ? byId.get(r.id) : undefined;
    if (!c || failed(r)) continue;
    const first = c.eerste_tool[0];
    const family = rows.get(first === undefined ? TOTAL : toolFamily(first));
    const key = r.eersteTool === null ? "geen" : c.eerste_tool.includes(r.eersteTool) ? "goed" : "fout";
    const skillOk = c.skills.every((s) => r.skills.includes(s));
    for (const row of [family, rows.get(TOTAL)]) {
      if (!row) continue;
      row[key]++;
      if (skillOk) row.skillsOk++;
    }
  }
  return [...rows.values()];
}

/** Registry tools that no routing case lists in `eerste_tool`. */
export function uncoveredTools(registry: Iterable<string>, cases: readonly RoutingCase[]): string[] {
  const covered = new Set(cases.flatMap((c) => c.eerste_tool));
  return [...registry].filter((t) => !covered.has(t)).sort();
}

/** Registry tools never seen as the first dutch-data tool in the results. */
export function unreachedTools(registry: Iterable<string>, results: readonly EvalResult[]): string[] {
  const seen = new Set(results.flatMap((r) => (r.eersteTool === null ? [] : [r.eersteTool])));
  return [...registry].filter((t) => !seen.has(t)).sort();
}

export function summarise(
  results: readonly EvalResult[],
  triggerCases: readonly TriggerCase[],
  routingCases: readonly RoutingCase[],
  skills: readonly string[],
): Summary {
  return {
    skills: scoreTriggers(results, triggerCases, skills),
    routing: scoreRouting(results, routingCases),
    totals: { runs: results.length, fout: results.filter(failed).length },
  };
}

function table(header: readonly string[], rows: readonly (readonly (string | number)[])[]): string[] {
  return [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ];
}

export function renderMarkdown(s: Summary): string {
  const skillRows = s.skills.map((r) => [r.skill, r.raak, r.gemist, r.vals, r.fout]);
  const routingRows = s.routing.filter((r) => r.goed + r.fout + r.geen > 0).map((r) => [r.family, r.goed, r.fout, r.geen, r.skillsOk]);
  return [
    "## Skill triggers",
    "",
    ...table(["skill", "raak", "gemist", "vals", "fout"], skillRows),
    "",
    "## Routing",
    "",
    ...table(["routing family", "goed", "fout", "geen", "skills ok"], routingRows),
    "",
    `Runs: ${s.totals.runs}, failed: ${s.totals.fout}`,
    "",
  ].join("\n");
}
