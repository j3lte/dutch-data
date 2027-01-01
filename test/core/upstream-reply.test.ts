// `Upstream.reply`: status, headers and body of one exchange, judged inside the breaker's guard.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { SourceUnavailable } from "../../src/core/errors.ts";
import { Upstream, type RequestSpec } from "../../src/core/http/upstream.ts";
import { json, runDriven, text, world, type Route } from "../support/effect.ts";

const SPEC: RequestSpec = { source: "demo", url: "https://demo.example/x", allowStatus: [400], acceptBody: (body) => body.startsWith("{"), acceptBodyMessage: "no data" };

function ask(spec: RequestSpec) {
  return Upstream.use((up) => up.reply(spec));
}

function eight(route: Route) {
  return runDriven(Effect.forEach([1, 2, 3, 4, 5, 6, 7, 8], () => Effect.flip(ask(SPEC))), { route });
}

describe("reply", () => {
  test("gives the status, the headers and the body, of an allowed status too", async () => {
    const got = await runDriven(ask(SPEC), { route: () => json({ detail: "bad" }, 400, { "x-left": "3" }) });
    expect(got).toMatchObject({ status: 400, body: '{"detail":"bad"}', headers: { "x-left": "3" } });
  });

  test("a 2xx body that is not accepted is a failure that opens the cutoff", async () => {
    const errors = await eight(() => text("<html>"));
    expect(errors[0]).toMatchObject({ reason: "status", status: 503, message: "no data" });
    expect(errors[7]).toBeInstanceOf(SourceUnavailable);
    expect(world().calls).toHaveLength(5);
  });
});
