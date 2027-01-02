// Token cost of `tools/list`: the bytes of tool JSON (name, title, description, inputSchema, annotations) a client
// receives, per source and per tool. Clients without deferred tool loading send all of it with every prompt.
//
//   bun run scripts/tool-size.ts            per-source table, then every tool (largest first)
//   bun run scripts/tool-size.ts --check    fail when a source exceeds its budget (BUDGETS below)
//
// The payload is the real one: a tools/list request through the HTTP MCP app (`httpApp` as a web handler, the real
// registry and McpServer), every source, raw tool and keyed tool enabled.
// Bytes are UTF-8 bytes of JSON.stringify(tool); the total is JSON.stringify(tools), so it includes the separators.
import { Layer } from "effect";
import { HttpRouter } from "effect/http";
import { servicesLayer } from "../src/app/cli.ts";
import { httpApp } from "../src/app/http/server.ts";
import { sources } from "../src/app/registry.ts";
import { loadConfig, SOURCE_ENV } from "../src/core/config.ts";
import { loggerLayer } from "../src/core/log.ts";

/**
 * Bytes of tool JSON per source: the measured size (the comment behind each line) plus 10 %, rounded up to the next
 * 100. Growth inside that headroom needs no reason. Growth past the budget does: every byte is paid on every prompt.
 * Write the reason above the line and set the budget to the new measured size plus 10 % again, not to the exact need.
 */
export const BUDGETS: Readonly<Record<string, number>> = {
  // raised 2026-12-20 (#85): the sentence that sends government data outside the sources to overheid_route; an eval
  // rerun showed the gain
  // raised 2026-12-20 (#91): dutch_data_map, the boundary map tool, always loaded
  "dutch-data": 1_800, // 1 590
  // Reset 2026-12-18 after slimTool (src/app/mcp/toolkit.ts): read-only tools send only readOnlyHint and
  // destructiveHint false, and the input schemas lose additionalProperties true, minLength 1 and the max-safe-integer
  // maximum. Reset 2026-12-25 (#178): every budget is the measured size plus 10 %; growth past it needs a reason.
  cbs: 18_300, // 16 584
  politie: 21_800, // 19 797
  tk: 27_400, // 24 899
  rechtspraak: 8_600, // 7 755
  // raised 2026-12-20 (#90): the worked RDW example and the output column names of agg and order
  // raised 2026-12-21 and 2026-12-22 (#103, #106, #107): overheid_get names the tools for official publications,
  // council documents, registered algorithms and Woo documents
  // raised 2026-12-25 (#179): overheid_query reads one place on a WMS map with `point`, and its description says so,
  // so that map layers are found without a call that fails
  overheid: 9_600, // 8 705
  // wetten_raw's description carries the SRU's index list
  // raised 2026-12-23 (#152): wetten_text says what to cite a version by, and that an id's dates are kept
  wetten: 3_500, // 3 159
  // the accident tools carry BRON's value lists as enums (provincie, aard, wegbeheerder), rws_assets its 12 asset kinds
  rws: 13_400, // 12 176
  ndw: 5_100, // 4 554
  // rdw_fleet_count carries the fuel x make refusal, the electric proxy and the hybrid gotchas in its description
  rdw: 7_800, // 7 059
  // pdok_features carries the bouwjaar, gebruiksdoel and bbox rules; pdok_locate says what its percelen are
  pdok: 4_900, // 4 417
  // lucht_series carries the 31-day cap, the daily roll-up and samenvatting/boven
  lucht: 4_500, // 4 016
  // knmi_summary carries aggregates, caps and notes; knmi_rain the rain gauges' own codes, the lag and the 08-08 day
  knmi: 7_200, // 6 504
  // tenderned_search and tenderned_count both carry the 15-field filter block (code glosses for soortOpdrachtgever and
  // procedure, the buyer-name rule): the maintainer lets budgets grow for a new source
  tenderned: 8_000, // 7 191
  // bekendmakingen_search has 16 parameters
  bekendmakingen: 3_700, // 3 289
  // raad_document carries the id pattern, paging, zoek and perLid
  raad: 4_500, // 4 010
  // algoritmes_search has 13 parameters
  algoritmes: 3_000, // 2 704
  rijksfin: 4_100, // 3 723
  woo: 2_900, // 2 618
  // duo_students and duo_exams carry the province and group enums
  duo: 7_700, // 6 998
  rivm: 5_800, // 5 241
  kiesraad: 6_100, // 5 485
  // rce_search and rce_count share nine filters
  rce: 4_000, // 3 613
  roo: 4_100, // 3 662
  // cbg_search has fourteen filters
  cbg: 3_100, // 2 749
  // four tools on the Omgevingswet and the old plans, with when to take which
  dso: 3_000, // 2 682
  // one tool: kadaster_history says what of the past it answers, and that the present is pdok_address's
  kadaster: 900, // 777
  // bodem_nearby has 7 parameters for three kinds of objects
  // raised 2026-12-25: bodem_geotop, whose description has to say "model" and TNO's terms before the call
  // raised 2026-12-30: bodem_pointcloud, the download links of the AHN laser points (#220)
  // raised 2027-01-01: bodem_cpt, and the search for CPTs with electrical conductivity in bodem_nearby (#224)
  // raised 2027-01-01: bodem_regis, whose description has to keep hydraulic and electrical conductivity apart (#229)
  // raised 2027-01-01: bodem_resistivity, two modes, whose description keeps electrical and hydraulic apart (#225)
  bodem: 9_900, // 9 330 on 2027-01-02, with cone resistance, friction and the page of a CPT (#238, #239)
};

export interface ToolSize {
  name: string;
  source: string;
  bytes: number;
}

export interface SourceSize {
  source: string;
  tools: number;
  bytes: number;
  budget?: number;
}

const encoder = new TextEncoder();

function byteLength(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
}

/** Bytes per tool, largest first. `sourceOf` maps a tool name to its source id (unknown names: "?"). */
export function measureTools(tools: readonly { name: string }[], sourceOf: ReadonlyMap<string, string>): ToolSize[] {
  const out = tools.map((t) => ({ name: t.name, source: sourceOf.get(t.name) ?? "?", bytes: byteLength(t) }));
  return out.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
}

/** Per-source totals, largest first, each with its budget when it has one. */
export function sumBySource(tools: readonly ToolSize[], budgets: Readonly<Record<string, number>> = BUDGETS): SourceSize[] {
  const by = new Map<string, SourceSize>();
  for (const t of tools) {
    let s = by.get(t.source);
    if (!s) {
      const budget = budgets[t.source];
      s = { source: t.source, tools: 0, bytes: 0, ...(budget === undefined ? {} : { budget }) };
      by.set(t.source, s);
    }
    s.tools++;
    s.bytes += t.bytes;
  }
  return [...by.values()].sort((a, b) => b.bytes - a.bytes);
}

/** One message per source over its budget or without one. Empty: all within budget. */
export function overBudget(sizes: readonly SourceSize[]): string[] {
  const out: string[] = [];
  for (const s of sizes) {
    if (s.budget === undefined) out.push(`${s.source}: no budget in scripts/tool-size.ts (${s.bytes} bytes)`);
    else if (s.bytes > s.budget) out.push(`${s.source}: ${s.bytes} bytes, budget ${s.budget} (+${s.bytes - s.budget})`);
  }
  return out;
}

function kb(bytes: number): string {
  return `${(bytes / 1000).toFixed(1)} KB`;
}

/** What is left of the budget, in percent of the size: far above 10 % means the source shrank and its budget did not. */
function room(s: SourceSize): string {
  return s.budget === undefined ? "" : `${Math.round((s.budget / s.bytes - 1) * 100)} %`;
}

/** Plain-text report: sources, then tools. `total` is the size of the whole tools array. */
export function formatReport(sizes: readonly SourceSize[], tools: readonly ToolSize[], total: number): string {
  const lines = ["source        tools     bytes    budget    room"];
  for (const s of sizes) {
    const budget = s.budget === undefined ? "-" : String(s.budget);
    lines.push(`${s.source.padEnd(12)}  ${String(s.tools).padStart(5)}  ${String(s.bytes).padStart(8)}  ${budget.padStart(8)}  ${room(s).padStart(6)}`.trimEnd());
  }
  lines.push(`total         ${String(tools.length).padStart(5)}  ${String(total).padStart(8)}  (${kb(total)}, ~${Math.round(total / 4)} tokens)`, "");
  for (const t of tools) lines.push(`${String(t.bytes).padStart(6)}  ${t.source.padEnd(12)}  ${t.name}`);
  return lines.join("\n");
}

function toolSources(): Map<string, string> {
  const out = new Map<string, string>();
  for (const s of sources) for (const t of s.tools) out.set(t.name, s.id);
  return out;
}

/** The tools array of a tools/list response, which may come as JSON or as one SSE event. */
export function toolsFromBody(body: string): { name: string }[] {
  const data = body.trimStart().startsWith("{") ? body : (/^data: (.*)$/m.exec(body)?.[1] ?? "");
  const msg = JSON.parse(data) as { result?: { tools?: { name: string }[] } };
  if (!msg.result?.tools) throw new Error(`tools/list: unexpected response ${body.slice(0, 200)}`);
  return msg.result.tools;
}

const HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" };

function rpc(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/mcp", { method: "POST", headers: { ...HEADERS, ...headers }, body: JSON.stringify(body) });
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "tool-size", version: "1" } },
};

/** Every key "set", so that no tool is left out of the measure for want of one. */
const DUMMY_KEYS = Object.fromEntries(SOURCE_ENV.map((name) => [name, "dummy-value-for-tool-size"]));

/** tools/list through the HTTP MCP app with every source, raw tool and keyed tool enabled (initialize, then the session's list). */
export async function listTools(): Promise<{ name: string }[]> {
  const config = loadConfig({ ...DUMMY_KEYS, RAW_TOOLS: "true", CACHE_DISABLED: "true" });
  // the app logs each request to stderr
  const layer = Layer.merge(httpApp(config).pipe(Layer.provide(servicesLayer(config))), loggerLayer("error"));
  const web = HttpRouter.toWebHandler(layer, { disableLogger: true });
  try {
    const init = await web.handler(rpc(INITIALIZE));
    const session = init.headers.get("mcp-session-id");
    if (!session) throw new Error(`initialize: no session (HTTP ${init.status}) ${(await init.text()).slice(0, 200)}`);
    const res = await web.handler(rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-session-id": session }));
    return toolsFromBody(await res.text());
  } finally {
    await web.dispose();
  }
}

/**
 * The tools/list entries of one source as the wire carries them, and their bytes. For tests: an MCP test client
 * decodes through McpSchema, which fills the default annotation hints back in, so it measures more than is sent.
 */
export async function wireToolsOf(sourceId: string): Promise<{ names: string[]; bytes: number }> {
  const owned = new Set(sources.find((s) => s.id === sourceId)?.tools.map((t) => t.name) ?? []);
  const listed = (await listTools()).filter((t) => owned.has(t.name));
  return { names: listed.map((t) => t.name), bytes: listed.reduce((n, t) => n + byteLength(t), 0) };
}

async function main(args: string[]): Promise<number> {
  const list = await listTools();
  const tools = measureTools(list, toolSources());
  const sizes = sumBySource(tools);
  console.log(formatReport(sizes, tools, byteLength(list)));
  if (!args.includes("--check")) return 0;
  const over = overBudget(sizes);
  for (const msg of over) console.error(`over budget: ${msg}`);
  return over.length ? 1 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
