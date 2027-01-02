// Offline: tk's OData client on the core getJson and followNextLinks. Pins the error classes, retry behaviour, headers
// and paging caps that tk had with its own GET, so moving onto core changes none of them.
import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { Cache } from "../../../src/core/cache/cache.ts";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { Upstream, type RequestSpec } from "../../../src/core/http/upstream.ts";
import { applyPages, count, list, MAX_APPLY_PAGES, one } from "../../../src/sources/tk/odata.ts";
import { json, text } from "../../support/effect.ts";
import { allowNonV5Names, h, mock, run, useSession } from "./harness.ts";

useSession();

const MSG = "Could not find a property named 'Foo'.";
const body400 = (): Response => json({ error: { code: "", message: MSG } }, 400);
const HTML_400 = "<html><body><h1>Bad Request</h1></body></html>";

/** The failure of an effect (a defect or success fails the test). */
async function failure(effect: Parameters<typeof run>[0]): Promise<unknown> {
  const exit = await run(Effect.exit(effect));
  if (!Exit.isFailure(exit)) throw new Error("expected a failure");
  const e = exit.cause.reasons.find((r) => r._tag === "Fail");
  if (!e || e._tag !== "Fail") throw new Error("expected a Fail, got " + String(exit.cause));
  return e.error;
}

function expectInput(e: unknown, message: string): void {
  expect(e).toBeInstanceOf(ToolInputError);
  const t = e as ToolInputError;
  expect(t.message).toBe(`Tweede Kamer OData rejected the query: ${message}`);
  expect(t.hint).toContain("$top ≤ 250");
}

const rows = (n: number, from = 0): { Id: number }[] => Array.from({ length: n }, (_, i) => ({ Id: from + i }));
const next = (n: number): string => `https://gegevensmagazijn.tweedekamer.nl/OData/v5/Zaak?$skiptoken=${n}`;

describe("HTTP 400 is the caller's query", () => {
  test("one", async () => {
    allowNonV5Names(); // sends the unknown property `Foo` on purpose
    const calls = mock(body400);
    expectInput(await failure(one("Zaak", { $filter: "Foo eq 1" })), MSG);
    expect(calls.length).toBe(1);
  });

  test("first page of a list", async () => {
    const calls = mock(body400);
    expectInput(await failure(list("Zaak", {}, 25)), MSG);
    expect(calls.length).toBe(1);
  });

  test("second page of a list: input error, no partial rows", async () => {
    const calls = mock((url) => (url.searchParams.has("$skiptoken") ? body400() : json({ value: rows(250), "@odata.nextLink": next(1) })));
    expectInput(await failure(list("Zaak", {}, 400)), MSG);
    expect(calls.length).toBe(2);
  });

  test("second page of $apply", async () => {
    mock((url) => (url.searchParams.has("$skiptoken") ? body400() : json({ value: rows(250), "@odata.nextLink": next(1) })));
    expectInput(await failure(applyPages("Zaak", { $apply: "groupby((Soort))" }, 1000)), MSG);
  });

  test("an HTML 400 page gives the same message text as before", async () => {
    mock(() => text(HTML_400, 400, "text/html"));
    const e = (await failure(one("Zaak"))) as ToolInputError;
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toBe(`Tweede Kamer OData rejected the query: (HTML error page)`);
  });

  test("a cached one: nothing is stored, the input error comes back each time", async () => {
    allowNonV5Names(); // sends the unknown property `Foo` on purpose
    const calls = mock(body400);
    expectInput(await failure(one("Zaak", { $filter: "Foo eq 1" }, 3600)), MSG);
    expectInput(await failure(one("Zaak", { $filter: "Foo eq 1" }, 3600)), MSG);
    expect(calls.length).toBe(2);
    mock(() => json({ value: [] }));
    expect(await run(one("Zaak", { $filter: "Foo eq 1" }, 3600))).toEqual({ value: [] });
  });
});

describe("other statuses keep their class and retries", () => {
  test("500 then 200 retries and returns the rows", async () => {
    let n = 0;
    const calls = mock(() => (n++ === 0 ? new Response("boom", { status: 500 }) : json({ value: rows(2) })));
    expect((await run(list("Zaak", {}, 25))).rows).toEqual(rows(2));
    expect(calls.length).toBe(2);
  });

  test("500 for good: UpstreamError 500 (core reads the first 500, then Upstream retries 1 + 3)", async () => {
    const calls = mock(() => new Response("boom", { status: 500 }));
    const e = (await failure(one("Zaak"))) as UpstreamError;
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e.status).toBe(500);
    expect(calls.length).toBe(5);
  });

  test("429 then 200 retries", async () => {
    let n = 0;
    const calls = mock(() => (n++ === 0 ? new Response("slow down", { status: 429, headers: { "retry-after": "1" } }) : json({ value: rows(1) })));
    expect((await run(list("Zaak", {}, 25))).rows).toEqual(rows(1));
    expect(calls.length).toBe(2);
  });

  test("404: UpstreamError status 404, no retry", async () => {
    const calls = mock(() => json({ error: { message: "Resource not found" } }, 404));
    const e = (await failure(one("Zaak/00000000-0000-4000-8000-000000000000"))) as UpstreamError;
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e.status).toBe(404);
    expect(e.message).toBe("Resource not found (GET https://gegevensmagazijn.tweedekamer.nl/OData/v5/Zaak/00000000-0000-4000-8000-000000000000)");
    expect(calls.length).toBe(1);
  });
});

describe("requests and paging", () => {
  test("accept header", async () => {
    const calls = mock(() => json({ value: [] }));
    await run(one("Zaak"));
    expect(calls[0]?.headers.accept).toBe("application/json;odata.metadata=none");
  });

  test("a count is not read from the page that an older version stored under the URL", async () => {
    const calls = mock(() => json({ value: [], "@odata.count": 7 }));
    expect(await run(count("Zaak"))).toBe(7);
    const key = calls[0]?.url as string;
    await run(Effect.flatMap(Cache, (c) => c.cached({ source: "tk", key, ttlSeconds: 600 }, Effect.succeed({ value: [], "@odata.count": 3 }))));
    expect(await run(count("Zaak", undefined, 600))).toBe(7);
    expect(calls).toHaveLength(2);
  });

  test("a list follows nextLink, keeps the last page whole, reports the count of the first page that has one", async () => {
    mock((url) => {
      const t = Number(url.searchParams.get("$skiptoken") ?? 0);
      return json({ value: rows(250, t * 250), "@odata.count": 700, ...(t < 2 ? { "@odata.nextLink": next(t + 1) } : {}) });
    });
    const r = await run(list("Zaak", { $count: "true" }, 300));
    expect(r.rows.length).toBe(300);
    expect(r.count).toBe(700);
    expect(r.more).toBe(true);
  });

  test("$apply stops at MAX_APPLY_PAGES and reports afgekapt", async () => {
    const calls = mock((url) => json({ value: rows(1, Number(url.searchParams.get("$skiptoken") ?? 0)), "@odata.nextLink": next(calls.length) }));
    const r = await run(applyPages("Zaak", { $apply: "groupby((Soort))" }));
    expect(calls.length).toBe(MAX_APPLY_PAGES);
    expect(r.rows.length).toBe(MAX_APPLY_PAGES);
    expect(r.afgekapt).toBe(true);
  });

  test("every request carries tk's throttle key (one, a list page, an $apply page)", async () => {
    mock(() => json({ value: rows(1) }));
    const specs: RequestSpec[] = [];
    const spy = Effect.updateService(Upstream, (up) => ({
      ...up,
      reply: (spec: RequestSpec) => {
        specs.push(spec);
        return up.reply(spec);
      },
    }));
    await run(Effect.all([one("Zaak"), list("Zaak", {}, 25), applyPages("Zaak", { $apply: "groupby((Soort))" })]).pipe(spy));
    expect(specs.length).toBe(3);
    for (const spec of specs) expect(spec.throttle).toEqual({ key: "tk", perSecond: 12 });
  });
});
