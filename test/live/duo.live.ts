/**
 * Live smoke tests against onderwijsdata.duo.nl (keyless CKAN) and the exam CSV on duo.nl. Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live duo [case]`. About 45 requests at 4/s, one 4 MB download.
 */
import { assert, callTool, rejects, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

async function obj(name: string, input: Record<string, unknown> = {}): Promise<Row> {
  return (await callTool(name, input)) as Row;
}

/** The ends of a count or rate: 5 is [5, 5], "5-8" is [5, 8]. */
function ends(x: unknown): [number, number] {
  const [low, high = low] = String(x).split("-").map(Number);
  assert(Number.isFinite(low) && Number.isFinite(high) && (low as number) <= (high as number), `not a count or range: ${JSON.stringify(x)}`);
  return [low as number, high as number];
}

function rows(x: unknown): Row[] {
  assert(Array.isArray(x), `expected an array, got ${JSON.stringify(x)}`);
  return x as Row[];
}

export const cases: LiveCase[] = [
  {
    name: "schools: a gemeente by GM code, BRIN and board on a row; an unknown name is an error",
    async run() {
      const r = await obj("duo_schools", { gemeente: "GM0153", niveau: "vo", limit: 100 });
      const d = rows(r.scholen);
      assert(Number(r.totaal) > 5 && d.every((s) => /^\d{2}[A-Z]{2}\d{2}$/.test(String(s.brin)) && s.gemeente === "ENSCHEDE" && s.bestuur), `rows ${JSON.stringify(d[0])}`);
      await rejects(callTool("duo_schools", { gemeente: "Enschedee" }), /unknown gemeente/);
    },
  },
  {
    name: "school: every part of a primary school profile has figures",
    async run() {
      const r = await obj("duo_school", { school: "00AP", niveau: "bo" });
      for (const k of ["leerlingen", "schooladviezen", "doorstroomtoets", "referentieniveaus", "prognoseLeerlingen"]) {
        assert(rows(r[k]).length > 0, `${k}: ${JSON.stringify(r[k])}`);
      }
    },
  },
  {
    name: "exams: the newest file is found; a ranking of schools",
    async run() {
      const r = await obj("duo_exams", { gemeente: "Enschede", onderwijstype: "havo", per: "school" });
      assert(Number(String(r.schooljaar).slice(0, 4)) >= 2024, `schooljaar ${String(r.schooljaar)}`);
      assert(rows(r.rows).length > 0, JSON.stringify(r));
      const [low, high] = ends((r.totaal as Row).percentage);
      assert(low > 40 && high <= 100, `pass rate ${low}-${high}`);
    },
  },
  {
    name: "students: hbo and mbo totals per year",
    async run() {
      const hbo = await obj("duo_students", { onderwijs: "hbo" });
      const mbo = await obj("duo_students", { onderwijs: "mbo" });
      for (const r of [hbo, mbo]) {
        const d = rows(r.rows);
        const [low, high] = ends(d.at(-1)?.aantal);
        assert(d.length >= 5 && low > 300_000 && high < 700_000, JSON.stringify(d));
      }
      const first = await obj("duo_students", { onderwijs: "mbo", maat: "eerstejaars" });
      const [low, high] = ends(rows(first.rows)[0]?.aantal);
      assert(low > 100_000 && high < 300_000, JSON.stringify(first.rows));
    },
  },
  {
    name: "students: every hbo/wo table is found by name",
    async run() {
      for (const maat of ["ingeschreven", "eerstejaars", "inschrijvingen", "gediplomeerd"]) {
        for (const extra of [{}, { per: "geslacht" }, { per: "opleiding", limit: 1 }]) {
          assert(rows((await obj("duo_students", { onderwijs: "ho", maat, ...extra })).rows).length > 0, `${maat} ${JSON.stringify(extra)}`);
        }
      }
    },
  },
  {
    name: "query: datasets, schema, filter; an unknown value is an error",
    async run() {
      assert(Number((await obj("duo_query", {})).totaal) > 40, "datasets");
      const s = await obj("duo_query", { dataset: "poleerlingen-v1", schema: true });
      assert((s.kolommen as string[]).includes("PEILJAAR"), JSON.stringify(s));
      await rejects(callTool("duo_query", { dataset: "poleerlingen-v1", filter: ["INSTELLINGSCODE=ZZZZ"] }), /unknown value/);
    },
  },
];
