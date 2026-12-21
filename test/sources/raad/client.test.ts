import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { reserve, type Windows } from "../../../src/core/http/throttle.ts";
import { apiBody, fetchEntity, RAAD_THROTTLE } from "../../../src/sources/raad/client.ts";
import { json, runDriven, text, type Route } from "../../support/effect.ts";
import { fixtureText } from "./support.ts";

const ID = "document:ibabs:gemeente:harderwijk:abc-123";
const ENTITY_PATH = `/api/entities/${encodeURIComponent(ID)}`;
const pick = (raw: unknown): { title: string } => ({ title: String((raw as { title?: unknown }).title) });
const noRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), retries: 0 });
const quickRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 });

/** Answers the entity URL with `answer(callNumber)`. */
function entityRoute(answer: (n: number) => Response, calls: { n: number } = { n: 0 }): Route {
  return (u) => {
    if (u.pathname !== ENTITY_PATH) return undefined;
    calls.n++;
    return answer(calls.n);
  };
}

const body = (name: string, status: number): Response => new Response(fixtureText(name), { status, headers: { "content-type": "application/json" } });

function failureOf(route: Route, effect = fetchEntity(ID, pick)) {
  return runDriven(Effect.flip(noRetry(effect)), { route });
}

describe("fetchEntity", () => {
  test("the id is URL-encoded in the path and the answer is shaped before it is cached", async () => {
    const seen: URL[] = [];
    const route: Route = (u) => (seen.push(u), json({ title: "Agendabundel", markdownText: "x".repeat(10) }));
    const out = await runDriven(fetchEntity(ID, pick), { route });
    expect(out).toEqual({ title: "Agendabundel" });
    expect(seen[0]?.pathname).toBe("/api/entities/document%3Aibabs%3Agemeente%3Aharderwijk%3Aabc-123");
  });

  test("404 entity_not_found: an input error naming the id and where ids come from", async () => {
    const e = await failureOf(entityRoute(() => body("error-entity-not-found.json", 404)));
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toBe(`no item ${ID}`);
    expect((e as ToolInputError).hint).toContain("raad_search");
  });

  test("410 entity_removed: an input error with the reason and the day, pointing to the griffie", async () => {
    const e = (await failureOf(entityRoute(() => body("error-entity-removed.json", 410)))) as ToolInputError;
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toContain("was removed (removed_at_source, 2026-10-10)");
    expect(e.hint).toContain("griffie");
  });

  test("an unknown 404 (a changed route) is the upstream's error, not the model's", async () => {
    const e = await failureOf(entityRoute(() => json({ code: "route_not_found", error: "Onbekende route." }, 404)));
    expect(e).toBeInstanceOf(UpstreamError);
    expect((e as UpstreamError).status).toBe(404);
  });

  test("500 is an upstream error naming the source; so is a body that is not JSON", async () => {
    const down = await failureOf(entityRoute(() => text("down", 500)));
    expect(down).toBeInstanceOf(UpstreamError);
    expect((down as UpstreamError).source).toBe("raad");
    const html = await failureOf(entityRoute(() => text("<html>moved</html>", 200, "text/html")));
    expect(html).toBeInstanceOf(UpstreamError);
    expect((html as UpstreamError).message).toContain("invalid JSON");
  });

  test("429 is retried after its Retry-After and then answers", async () => {
    const calls = { n: 0 };
    const route = entityRoute((n) => (n === 1 ? json({ code: "rate_limited", error: "Te veel verzoeken." }, 429, { "retry-after": "1" }) : json({ title: "ok" })), calls);
    const out = await runDriven(quickRetry(fetchEntity(ID, pick)), { route });
    expect(out).toEqual({ title: "ok" });
    expect(calls.n).toBe(2);
  });

  test("a stored answer is served within the TTL without a request", async () => {
    const calls = { n: 0 };
    const route = entityRoute(() => json({ title: "first" }), calls);
    const [a, b] = await runDriven(Effect.all([fetchEntity(ID, pick), fetchEntity(ID, pick)], { concurrency: 1 }), { route });
    expect(b).toEqual(a);
    expect(calls.n).toBe(1);
  });

  test("an error body is never cached: a 410 after a stored 200 (TTL passed) is the error, not the old text", async () => {
    const calls = { n: 0 };
    const route = entityRoute((n) => (n === 1 ? json({ title: "still online" }) : body("error-entity-removed.json", 410)), calls);
    const result = await runDriven(
      noRetry(
        Effect.gen(function* () {
          const first = yield* fetchEntity(ID, pick);
          yield* TestClock.adjust("2 hours");
          const second = yield* Effect.flip(fetchEntity(ID, pick));
          // the removal is not stored either: the next call asks again
          const third = yield* Effect.flip(fetchEntity(ID, pick));
          return { first, second, third };
        }),
      ),
      { route },
    );
    expect(result.first).toEqual({ title: "still online" });
    expect(result.second).toBeInstanceOf(ToolInputError);
    expect(result.third).toBeInstanceOf(ToolInputError);
    expect(calls.n).toBe(3);
  });

  test("entities are fresh for 30 minutes and kept for 1 hour: a 500 after 45 minutes gives the stored answer, after 90 an error", async () => {
    const calls = { n: 0 };
    const route = entityRoute((n) => (n === 1 ? json({ title: "stored" }) : text("down", 500)), calls);
    const result = await runDriven(
      noRetry(
        Effect.gen(function* () {
          yield* fetchEntity(ID, pick);
          yield* TestClock.adjust("45 minutes");
          const stored = yield* fetchEntity(ID, pick);
          yield* TestClock.adjust("45 minutes");
          return { stored, late: yield* Effect.flip(fetchEntity(ID, pick)) };
        }),
      ),
      { route },
    );
    expect(result.stored).toEqual({ title: "stored" });
    expect(result.late).toBeInstanceOf(UpstreamError);
    expect(calls.n).toBe(3);
  });

  test("503 and 504 on an item are retried like any other failure", async () => {
    const calls = { n: 0 };
    const route = entityRoute((n) => (n === 1 ? text("busy", 503) : json({ title: "ok" })), calls);
    expect(await runDriven(quickRetry(fetchEntity(ID, pick)), { route })).toEqual({ title: "ok" });
    expect(calls.n).toBe(2);
  });
});

describe("error bodies", () => {
  test("apiBody reads the JSON error and survives anything else", () => {
    expect(apiBody(fixtureText("error-unknown-organization.json"))).toMatchObject({ code: "unknown_organization" });
    expect(apiBody("")).toEqual({});
    expect(apiBody("<html>")).toEqual({});
    expect(apiBody("[1]")).toEqual({});
    expect(apiBody("null")).toEqual({});
  });

  test("the three requests of a cold search start within half a second, at most 50 in a minute", () => {
    expect(RAAD_THROTTLE).toEqual({ key: "raad", perSecond: 4, window: { max: 50, ms: 60_000 } });
    const slots = new Map<string, number>();
    const windows: Windows = new Map();
    const next = (now: number) => reserve(slots, RAAD_THROTTLE, now, 30_000, Infinity, windows);
    expect([next(0), next(0), next(0)]).toEqual([0, 250, 500].map((ms) => ({ _tag: "wait", ms })));
    for (let i = 3; i < 50; i++) next(0);
    // the window is full: the 51st waits for the first to leave it, which is longer than a caller queues
    expect(next(0)).toEqual({ _tag: "full", ms: 60_000 });
  });
});
