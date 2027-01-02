/**
 * Readers that look at the status or the headers themselves, against a connection that breaks while the body arrives:
 * they ask once more, as `Upstream.json` does, and nobody sees it. An error status is an answer without its body too.
 * The OData reader has its own tests (test/core/odata.test.ts).
 */
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { inputError } from "../../src/core/errors.ts";
import { requestParsed } from "../../src/core/http/request-parsed.ts";
import { examData } from "../../src/sources/duo/exams.ts";
import { papi } from "../../src/sources/politie/client.ts";
import { raadGet } from "../../src/sources/raad/client.ts";
import { getXml } from "../../src/sources/rechtspraak/client.ts";
import { fetchJson } from "../../src/sources/rijksfin/client.ts";
import { rawDdapi } from "../../src/sources/rws/raw.ts";
import { resetMidBody, stalledBody } from "../support/broken-bodies.ts";
import { drive, json, type Route, runTest, type TestServices, text, world } from "../support/effect.ts";
import { examCsv } from "./duo/helpers.ts";

const BODY = { Succesvol: true, n: 1 };
const READERS: [name: string, read: Effect.Effect<unknown, unknown, TestServices>, answer: () => Response][] = [
  ["a shared JSON request", requestParsed({ source: "t", url: "https://api.example.org/x" }), () => json(BODY)],
  ["politie: api.politie.nl", papi("v4/nieuws"), () => json(BODY)],
  ["raad", raadGet("https://openbesluitvorming.nl/api/x", { key: "k", ttlSeconds: 60, staleSeconds: 60 }, (raw) => raw), () => json(BODY)],
  ["rijksfin", fetchJson("https://www.rijksfinancien.nl/x"), () => json(BODY)],
  ["rws: a raw question", rawDdapi({ dienst: "OphalenCatalogus", body: "{}" }), () => json(BODY)],
  ["duo: the exam file", examData(), () => text(examCsv([]))],
  ["rechtspraak: an XML document", getXml("https://data.rechtspraak.nl/uitspraken/content?id=x"), () => text("<open-rechtspraak/>")],
];

/** A body that hangs takes a minute of the test clock: in steps of a second, as steps of 100 ms cost a second of real time. */
function ask<A, E>(read: Effect.Effect<A, E, TestServices>, route: Route): Promise<A> {
  return runTest(drive(read, 1000), { route, clock: "test" });
}

test.each(READERS.flatMap(([name, read, answer]) => [resetMidBody, stalledBody].map((broken) => ({ name, broken, read, answer }))))("$name, $broken.name", async ({ read, answer, broken }) => {
  const want = await ask(read, answer);
  const asked = world().calls.length;
  const got = await ask(read, () => (world().calls.length === 1 ? broken() : answer()));
  expect(got).toEqual(want);
  expect(world().calls).toHaveLength(asked + 1);
});

const RAAD_BUSY = raadGet("https://openbesluitvorming.nl/api/x", { key: "k", ttlSeconds: 60, staleSeconds: 60, allowStatus: [503] }, (raw) => raw);
const ERRORS: [name: string, status: number, read: Effect.Effect<unknown, unknown, TestServices>, want: unknown][] = [
  ["a shared JSON request", 404, requestParsed({ source: "t", url: "https://api.example.org/x", allowStatus: [404] }, (status) => (status === 404 ? inputError("unknown", "x") : undefined)), { _tag: "ToolInputError", message: "unknown" }],
  ["politie", 400, papi("v4/nieuws"), { _tag: "UpstreamError", status: 400, message: "api.politie.nl refused v4/nieuws: no reason given" }],
  ["politie: a case of the other kind", 404, papi("v5/gezocht-zaak", {}, { missingOk: true }), { found: null }],
  ["raad", 404, raadGet("https://openbesluitvorming.nl/api/x", { key: "k", ttlSeconds: 60, staleSeconds: 60 }, (raw) => raw), { _tag: "UpstreamError", status: 404, reason: "status" }],
  ["raad: a busy search", 503, RAAD_BUSY, { _tag: "UpstreamError", status: 503, reason: "status" }],
  ["rijksfin: no such year", 404, fetchJson("https://www.rijksfinancien.nl/x"), { found: null }],
  // not the "no data" of an answer without a body
  ["rws: a raw question", 400, rawDdapi({ dienst: "OphalenCatalogus", body: "{}" }), { _tag: "ToolInputError", message: "the DD-API refused the request: no reason given" }],
  ["rechtspraak", 400, getXml("https://data.rechtspraak.nl/uitspraken/zoeken?x"), { _tag: "UpstreamError", status: 400, message: "no reason given" }],
];

test.each(ERRORS.flatMap(([name, status, read, want]) => [resetMidBody, stalledBody].map((broken) => ({ name, status, broken, read, want }))))("the status $status whose body breaks is an answer and is not asked again: $name, $broken.name", async ({ status, broken, read, want }) => {
  const body = () => (broken === resetMidBody ? resetMidBody("terminated", status) : stalledBody(undefined, status));
  const got = await ask(Effect.match(read, { onFailure: (e): unknown => e, onSuccess: (found): unknown => ({ found }) }), body);
  expect(got).toMatchObject(want as object);
  expect(world().calls).toHaveLength(1);
});
