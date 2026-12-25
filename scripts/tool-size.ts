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

/** Bytes of tool JSON per source. Raise a budget only with a reason: every byte is paid on every prompt. */
export const BUDGETS: Readonly<Record<string, number>> = {
  // raised 2026-12-20 (#85): the sentence that sends government data outside the sources to overheid_route (449 bytes);
  // an eval rerun showed the gain
  // raised 2026-12-20 (#91): dutch_data_map, the boundary map tool, always loaded (1 088 bytes; 1 537 with the
  // sources tool)
  "dutch-data": 1_600, // 1 590
  // Reset 2026-12-18 after slimTool (src/app/mcp/toolkit.ts): read-only tools send only readOnlyHint and
  // destructiveHint false, and the input schemas lose additionalProperties true, minLength 1 and the max-safe-integer
  // maximum (103 848 -> 94 914 bytes in all). Each budget is the slim measurement rounded up to 100 plus 200 bytes of
  // headroom; growth past it needs a reason.
  cbs: 16_600, // 16 358
  politie: 19_800, // 19 550
  tk: 24_900, // 24 642
  rechtspraak: 7_900, // 7 618
  // raised 2026-12-20 (#90): the worked RDW example and the output column names of agg and order (+294 bytes)
  // raised 2026-12-21 (#103): overheid_get names bekendmakingen_* as the tools for official publications (+36 bytes)
  // raised 2026-12-21 (#106): overheid_get names raad_* as the tools for council documents (+26 bytes)
  // raised 2026-12-21 (#107): overheid_get names algoritmes_* as the tools for registered algorithms (+25 bytes)
  // raised 2026-12-22: overheid_get names woo_* as the tools for Woo documents (+11 bytes)
  // raised 2026-12-25 (#179): overheid_query reads one place on a WMS map: the `point` parameter and its sentence in
  // the description (+161 bytes), so that map layers (height, heat, noise, soil) are found without a call that fails
  // raised 2026-12-25 (#179): the description says what `point` does, and useful text is not cut for bytes;
  // the budget is the measured size plus 10 %
  overheid: 9_580, // 8 706
  // wetten_raw's description carries the SRU's index list
  // raised 2026-12-23 (#152): wetten_text says what to cite a version by, and that an id's dates are kept (+126 bytes)
  wetten: 3_300, // 3 291
  // the accident tools carry BRON's value lists as enums (provincie, aard, wegbeheerder), rws_assets its 12 asset kinds
  rws: 12_300, // 12 022
  // 2026-12-22 (#142): ndw_charging 1 138 bytes (9 parameters)
  ndw: 4_900, // 4 419
  // rdw_fleet_count carries the fuel x make refusal, the electric proxy and the hybrid gotchas in its description (3 012)
  // 2026-12-24 (#151): rdw_parking_now (927 bytes)
  rdw: 7_100, // 7 059
  // 2026-12-21 (#101): pdok_features carries the bouwjaar, gebruiksdoel and bbox rules (2 015 bytes), the three other tools
  // 720 to 845 each (pdok_locate says what its percelen are)
  pdok: 4_600, // 4 385
  // lucht_series carries the 31-day cap, the daily roll-up and samenvatting/boven (1 582 bytes, 8 parameters); the other three 523 to 1 026
  lucht: 4_400, // 3 990
  // 2026-12-21 (#100): knmi_summary 1 462 (aggregates, caps, notes), knmi_daily 1 338, knmi_hourly 1 188, knmi_stations 933
  // 2026-12-21 (#115): knmi_rain 1 319 (rain gauges: own codes, the lag, the 08-08 day), knmi_stations +212 for netwerk
  knmi: 7_100, // 6 480
  // 2026-12-21 (#105): tenderned_search 2 790 and tenderned_count 2 831 both carry the 15-field filter block (about 2 300 bytes
  // each: code glosses for soortOpdrachtgever and procedure, the buyer-name rule), tenderned_tender 839, tenderned_buyers 502.
  // The shared block is accepted over the 5 kB target (the maintainer lets budgets grow for a new source): measured + ~10 %.
  tenderned: 7_650, // 6 962
  // 2026-12-21 (#103): bekendmakingen_search has 16 parameters (2 470 bytes); bekendmakingen_text 758
  bekendmakingen: 3_600, // 3 228
  // 2026-12-21 (#106): raad_search 1 768 bytes, raad_document 1 221 (id pattern, paging, zoek, perLid), raad_sources 909
  raad: 4_300, // 3 898
  // 2026-12-21 (#107): algoritmes_search 2 219 (13 parameters), algoritmes_detail 485
  algoritmes: 2_950, // 2 704
  // 2026-12-21 (#108): rijksfin_budget 1 946 bytes, rijksfin_instruments 1 690; measured + ~10 %
  rijksfin: 4_000, // 3 636
  // 2026-12-22: woo_search and woo_document; measured + ~10 %
  woo: 2_900, // 2 602
  // 2026-12-22: five duo_* tools; duo_students and duo_exams carry the province and group enums. Measured + ~10 %
  duo: 7_000, // 6 383
  // 2026-12-22: rivm_health, rivm_vaccination, rivm_mortality and rivm_care_costs; measured + ~5 %
  rivm: 5_400, // 5 144
  // 2026-12-22: the five kiesraad tools (election results); measured + ~10 %
  kiesraad: 5_500, // 5 041
  // 2026-12-22: rce_monument, rce_search and rce_count; search and count share nine filters
  rce: 3_700, // 3 534
  // 2026-12-22: roo_organisation, roo_search and roo_changes
  roo: 3_700, // 3 662
  // 2026-12-22 (#134): cbg_search and cbg_medicine; search has fourteen filters
  cbg: 2_750, // 2 500
  // 2026-12-24 (#146): four tools on the Omgevingswet and the old plans, with when to take which
  dso: 2_900, // 2 632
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

/** Plain-text report: sources, then tools. `total` is the size of the whole tools array. */
export function formatReport(sizes: readonly SourceSize[], tools: readonly ToolSize[], total: number): string {
  const lines = ["source        tools     bytes    budget"];
  for (const s of sizes) {
    const budget = s.budget === undefined ? "-" : String(s.budget);
    lines.push(`${s.source.padEnd(12)}  ${String(s.tools).padStart(5)}  ${String(s.bytes).padStart(8)}  ${budget.padStart(8)}`);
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
