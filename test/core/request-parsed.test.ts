import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { UpstreamError } from "../../src/core/errors.ts";
import { requestParsed } from "../../src/core/http/request-parsed.ts";
import { runTest } from "../support/effect.ts";

describe("requestParsed", () => {
  test("`refuse` gets the headers of the response as a third argument", async () => {
    const spec = { source: "t", url: "https://example.org/x", retries: 0, allowStatus: [429] };
    const seen: string[] = [];
    const call = requestParsed(spec, (status, body, headers) => {
      seen.push(`${status} ${body} ${headers["x-left"]}`);
      return new UpstreamError({ source: "t", status, message: "refused", reason: "refused" });
    });
    await runTest(Effect.flip(call), { route: () => new Response("slow", { status: 429, headers: { "X-Left": "7" } }) });
    expect(seen).toEqual(["429 slow 7"]);
  });
});
