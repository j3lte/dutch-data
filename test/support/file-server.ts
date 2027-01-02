/**
 * A server with links and real files, every file in a folder of the test: one `cbs_query` per call, and the download
 * of a link. At the end every file is closed and none is left.
 */
import { expect } from "bun:test";
import { Effect } from "effect";
import type { FileLimits } from "../../src/app/http/files.ts";
import { source } from "../../src/sources/cbs/index.ts";
import { runTest, type Route, type TestOptions, type TestServices } from "./effect.ts";
import { testFolder, type TestFolder } from "./held-files.ts";
import { app, INIT, messages, post, session } from "./http-app.ts";

const ENV = { PUBLIC_URL: "https://mcp.example.org/dutch-data", RATE_LIMIT_PER_MIN: "0" };

export async function onServer(o: TestOptions & { route: Route; limits?: Partial<FileLimits> }, body: (server: Server, folder: TestFolder) => Effect.Effect<void, never, TestServices>): Promise<void> {
  const folder = testFolder();
  try {
    await runTest(
      Effect.flatMap(serverWith(folder, o.limits ?? {}), (server) => body(server, folder)),
      { ...o, env: ENV },
    );
    expect(folder.allClosed()).toBe(true);
    expect(folder.left()).toEqual([]);
  } finally {
    folder.remove();
  }
}

function serverWith(folder: TestFolder, limits: Partial<FileLimits>) {
  return Effect.gen(function* () {
    const { send } = yield* app([source], [], "info", { dir: folder.dir, fs: folder.fs, limits });
    const headers = yield* session(send, INIT.params.protocolVersion);
    let id = 10;
    const call = (args: Record<string, unknown>) =>
      Effect.gen(function* () {
        const body = { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: "cbs_query", arguments: args } };
        const result = (yield* messages(yield* send(post(body, headers))))[0]?.result;
        return { text: (result?.content as Array<{ text: string }>)[0]?.text ?? "", isError: result?.isError === true };
      });
    const download = (text: string) =>
      Effect.gen(function* () {
        const path = /https:\/\/mcp\.example\.org\/dutch-data(\/download\/[A-Za-z0-9_-]{43})/.exec(text)?.[1];
        const res = yield* send(new Request(`http://localhost${path}`));
        return { headers: res.headers, body: new TextDecoder("utf-8", { ignoreBOM: true }).decode(yield* Effect.promise(() => res.arrayBuffer())) };
      });
    return { call, download };
  });
}

export type Server = Effect.Success<ReturnType<typeof serverWith>>;
