/**
 * Readers that look at the status or the headers themselves, against a connection that breaks while the body arrives:
 * they ask once more, as `Upstream.json` does, and nobody sees it. The OData reader has its own tests
 * (test/core/odata.test.ts).
 */
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { requestParsed } from "../../src/core/http/request-parsed.ts";
import { examData } from "../../src/sources/duo/exams.ts";
import { papi } from "../../src/sources/politie/client.ts";
import { raadGet } from "../../src/sources/raad/client.ts";
import { fetchJson } from "../../src/sources/rijksfin/client.ts";
import { rawDdapi } from "../../src/sources/rws/raw.ts";
import { resetMidBody, stalledBody } from "../support/broken-bodies.ts";
import { json, runDriven, type TestServices, text, world } from "../support/effect.ts";
import { examCsv } from "./duo/helpers.ts";

const BODY = { Succesvol: true, n: 1 };
const READERS: [name: string, read: Effect.Effect<unknown, unknown, TestServices>, answer: () => Response][] = [
  ["a shared JSON request", requestParsed({ source: "t", url: "https://api.example.org/x" }), () => json(BODY)],
  ["politie: api.politie.nl", papi("v4/nieuws"), () => json(BODY)],
  ["raad", raadGet("https://openbesluitvorming.nl/api/x", { key: "k", ttlSeconds: 60, staleSeconds: 60 }, (raw) => raw), () => json(BODY)],
  ["rijksfin", fetchJson("https://www.rijksfinancien.nl/x"), () => json(BODY)],
  ["rws: a raw question", rawDdapi({ dienst: "OphalenCatalogus", body: "{}" }), () => json(BODY)],
  ["duo: the exam file", examData(), () => text(examCsv([]))],
];

test.each(READERS.flatMap(([name, read, answer]) => [resetMidBody, stalledBody].map((broken) => ({ name, broken, read, answer }))))("$name, $broken.name", async ({ read, answer, broken }) => {
  const want = await runDriven(read, { route: answer });
  const asked = world().calls.length;
  const got = await runDriven(read, { route: () => (world().calls.length === 1 ? broken() : answer()) });
  expect(got).toEqual(want);
  expect(world().calls).toHaveLength(asked + 1);
});
