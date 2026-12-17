import { expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { AppConfig } from "../../src/core/config.ts";
import { runTest, text, world } from "./effect.ts";

test("runTest provides a fake fetch and records calls", async () => {
  const out = await runTest(HttpClient.get("https://x.test/a").pipe(Effect.flatMap((r) => r.text)), {
    route: (u) => (u.pathname === "/a" ? text("ok") : undefined),
  });
  expect(out).toBe("ok");
  expect(world().calls.map((c) => c.url)).toEqual(["https://x.test/a"]);
});

test("unmatched routes answer 404", async () => {
  const res = await runTest(HttpClient.get("https://x.test/none").pipe(Effect.map((r) => ({ status: r.status, body: r.text }))).pipe(
    Effect.flatMap((o) => Effect.map(o.body, (body) => ({ status: o.status, body }))),
  ));
  expect(res.status).toBe(404);
  expect(res.body.startsWith("no mock route for")).toBe(true);
});

test("TestClock: a 60 s sleep completes after adjust", async () => {
  const out = await runTest(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.sleep("60 seconds").pipe(Effect.as("woke")));
      yield* TestClock.adjust("60 seconds");
      return yield* Fiber.join(fiber);
    }),
    { clock: "test" },
  );
  expect(out).toBe("woke");
});

test("AppConfig comes from env with the temp CACHE_DIR", async () => {
  const c = await runTest(Effect.service(AppConfig), { env: { OUTPUT_FORMAT: "json" } });
  expect(c.outputFormat).toBe("json");
  expect(c.cacheDir).toBe(world().cacheDir);
  const d = await runTest(Effect.service(AppConfig), { env: { CACHE_DIR: "/x" } });
  expect(d.cacheDir).toBe("/x");
});
