// Snapshot of today's `tools/list` (every source and raw tool enabled) for the Effect migration:
// later tasks diff the new Toolkit's tools/list against this fixture.
//
//   bun run scripts/snapshot-tools.ts [out.json]
import { writeFileSync } from "node:fs";
import { createHttpHandler } from "../src/mcp/http.ts";
import { loadConfig, setConfig } from "../src/config.ts";
import { setLogLevel } from "../src/log.ts";
import { toolsFromBody } from "./tool-size.ts";

const DEFAULT_OUT = "test/fixtures/tools-list-v020.json";

async function listTools(): Promise<{ name: string }[]> {
  const config = loadConfig({ RAW_TOOLS: "true" });
  setConfig(config);
  setLogLevel("error");
  const handler = createHttpHandler(config);
  try {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    return toolsFromBody(await (await handler.handle(req, "127.0.0.1")).text());
  } finally {
    await handler.close();
  }
}

async function main(out: string): Promise<void> {
  const tools = (await listTools()).sort((a, b) => a.name.localeCompare(b.name));
  writeFileSync(out, `${JSON.stringify(tools, null, 2)}\n`);
  console.log(`${tools.length} tools -> ${out}`);
}

await main(process.argv[2] ?? DEFAULT_OUT);
