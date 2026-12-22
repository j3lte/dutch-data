/**
 * Live smoke tests against api-organisaties.overheid.nl (network, keyless). Not part of `bun test`:
 *   CACHE_DIR=$(mktemp -d) bun run test:live roo
 */
import { dayAt } from "../../src/lib/dates.ts";
import { countAfter, type Sides } from "../support/roo-counts.ts";
import { assert, callTool, rejects, type LiveCase } from "./index.ts";

interface Org {
  naam: string;
  status: string;
  tot?: string | null;
  codes?: { code: string; oin?: string; kvk?: string };
  bron?: string;
  telefoon?: string;
  provincie?: string;
}

interface Listed {
  aantal: number;
  organisaties: { code: string; naam: string; status: string }[];
}

interface Changes {
  wijzigingen: { datum: string | null; soort: string; voor: string; na: string; grondslag: string | null }[];
}

async function call<T>(name: string, input: Record<string, unknown>): Promise<T> {
  return (await callTool(name, input)) as T;
}

/**
 * The official counts on the day below, and the code prefix of each kind. They show that what is current is told apart
 * from what was; later changes (herindelingen) move the expected number.
 */
const COUNTED_ON = "2026-12-22";
const DAY_AFTER = "2026-12-23";
const COUNTS = [
  ["gemeente", "gm", 342],
  ["provincie", "pv", 12],
  ["waterschap", "ws", 21],
  ["ministerie", "mnre", 12],
] as const;

async function changesSince(type: string): Promise<Sides[]> {
  const today = dayAt(Date.now());
  if (today < DAY_AFTER) return [];
  return (await call<{ wijzigingen: Sides[] }>("roo_changes", { type, van: DAY_AFTER, tot: today, max: 300 })).wijzigingen;
}

export const cases: LiveCase[] = [
  {
    name: "as many current gemeenten, provincies, waterschappen and ministeries as there are",
    async run() {
      for (const [soort, prefix, counted] of COUNTS) {
        const expected = countAfter(counted, prefix, await changesSince(soort));
        const out = await call<Listed>("roo_search", { soort, max: 700 });
        assert(out.aantal === expected, `${soort}: ${out.aantal}, expected ${expected} (${counted} on ${COUNTED_ON})`);
      }
    },
  },
  {
    name: "one gemeente by name, with codes, province, phone and page",
    async run() {
      const out = await call<Org>("roo_organisation", { organisatie: "Enschede" });
      assert(out.codes?.code === "gm0153" && out.codes.oin !== undefined && out.codes.kvk !== undefined, "codes");
      assert(out.provincie === "Overijssel" && out.status === "bestaat" && out.telefoon !== undefined, JSON.stringify(out).slice(0, 300));
      const page = await fetch(out.bron as string);
      assert(page.ok, `page ${out.bron}: ${page.status}`);
      for (const organisatie of [out.codes.oin, `kvk ${out.codes.kvk}`, "https://www.enschede.nl/"]) {
        const same = await call<Org>("roo_organisation", { organisatie });
        assert(same.codes?.code === "gm0153", `${organisatie}: ${same.naam}`);
      }
    },
  },
  {
    name: "a former gemeente is opgeheven",
    async run() {
      const out = await call<Org>("roo_organisation", { organisatie: "Weesp" });
      assert(out.status === "opgeheven" && out.tot === "2022-03-23", JSON.stringify(out).slice(0, 300));
    },
  },
  {
    name: "no contact persons in the Woo part",
    async run() {
      const out = JSON.stringify(await call("roo_organisation", { organisatie: "gm0153", onderdelen: ["woo", "regelingen", "classificaties", "domeinen"] }));
      assert(out.includes("Raadsstukken") || out.includes("categorie"), "no Woo index");
      assert(!/contactpersoon|wooContactpersonen|terAttentieVan/i.test(out), "a field about people");
    },
  },
  {
    name: "a merger, with its legal basis",
    async run() {
      const out = await call<Changes>("roo_changes", { organisatie: "Voorne aan Zee" });
      const merger = out.wijzigingen.find((w) => w.datum === "2023-01-01");
      assert(merger?.soort === "Samenvoeging" && merger.grondslag?.includes("stb-2022-307") === true, JSON.stringify(out.wijzigingen));
    },
  },
  {
    name: "an announced change",
    async run() {
      const out = await call<Changes>("roo_changes", { organisatie: "gm1696" });
      assert(out.wijzigingen.some((w) => w.datum === "2027-01-01"), JSON.stringify(out.wijzigingen));
    },
  },
  {
    name: "an unknown name says what comes near",
    run: () => rejects(callTool("roo_organisation", { organisatie: "Enschde" }), /gemeente Enschede \(gm0153\)/),
  },
];
