// Token cost of `tools/list`: the bytes of tool JSON (name, title, description, inputSchema, annotations) a client
// receives, per source and per tool. Clients without deferred tool loading send all of it with every prompt.
//
//   bun run scripts/tool-size.ts            per-source table, then every tool (largest first)
//   bun run scripts/tool-size.ts --check    fail when a source exceeds its budget (BUDGETS below)
//
// The payload is the real one: a tools/list request through the HTTP MCP app (`httpApp` as a web handler, the real
// registry and McpServer), every source and raw tool enabled.
// Bytes are UTF-8 bytes of JSON.stringify(tool); the total is JSON.stringify(tools), so it includes the separators.
import { Layer } from "effect";
import { HttpRouter } from "effect/http";
import { servicesLayer } from "../src/app/cli.ts";
import { httpApp } from "../src/app/http/server.ts";
import { sources } from "../src/app/registry.ts";
import { loadConfig } from "../src/core/config.ts";
import { loggerLayer } from "../src/core/log.ts";

/** Bytes of tool JSON per source. Raise a budget only with a reason: every byte is paid on every prompt. */
export const BUDGETS: Readonly<Record<string, number>> = {
  "dutch-data": 420,
  // set from the Effect app's measurement without the duplicate annotations.title (tk 26 631, politie 21 191, cbs
  // 15 941, rechtspraak 8 499, overheid 8 404 bytes) plus a little headroom; destructiveHint and idempotentHint, which
  // McpSchema always adds, cost ~45 bytes per tool over 0.2.0's list
  // 16 753 after compareTo on cbs_query and cbs_population (#28, 2026-12-18); 17 172 after perInhabitant and
  // minInhabitants on cbs_query (#31); 17 409 after aggregateTo on cbs_query (#32)
  cbs: 17_450,
  politie: 21_750,
  // 27 701 after rebasing tk_speaking_stats (#32, 885 bytes) on #39 and #41 (raise approved for the new tool)
  tk: 27_800,
  rechtspraak: 8_700,
  // 8 555 after overheid_query's gebied (2026-12-18); +129 for overheid_get's POST body argument (8 684)
  overheid: 8_750,
  // measured 3 177 bytes for its three tools (2026-12-18); wetten_raw's description carries the SRU's index list
  wetten: 3_300,
  // measured 7 402 bytes for six tools (2026-12-18); the accident tools carry BRON's value lists as enums (provincie,
  // aard, wegbeheerder) so a misspelled value is refused instead of counting 0
  // 12 085 bytes for ten tools (2026-12-18): rws_road, rws_assets (12 asset kinds as an enum), rws_waterway_objects and
  // the experimental rws_closures added
  rws: 13_300,
  // measured 3 536 (4 tools)
  ndw: 3_600,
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

/** tools/list through the HTTP MCP app with every source and raw tool enabled (initialize, then the session's list). */
async function listTools(): Promise<{ name: string }[]> {
  const config = loadConfig({ RAW_TOOLS: "true", CACHE_DISABLED: "true" });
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
