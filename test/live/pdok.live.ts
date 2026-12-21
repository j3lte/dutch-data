/**
 * Live smoke tests against PDOK (Locatieserver, BAG OGC API v2, BRK kadastrale kaart). Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live pdok [case]`. Dam 1 Amsterdam (Koninklijk Paleis) is the fixed point.
 */
import { callTool } from "../support/call-tool.ts";
import { assert, rejects, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

async function obj(name: string, input: Record<string, unknown> = {}): Promise<Row> {
  return (await callTool(name, input)) as Row;
}

function rows(x: unknown): Row[] {
  assert(Array.isArray(x), "expected an array");
  return x as Row[];
}

export const cases: LiveCase[] = [
  {
    name: "address Dam 1: bouwjaar and oppervlakte",
    async run() {
      const r = await obj("pdok_address", { adres: "Dam 1, Amsterdam" });
      const panden = rows(r.panden);
      assert(panden.some((p) => p.bouwjaar === 1914), `no pand with bouwjaar 1914: ${JSON.stringify(panden.map((p) => p.bouwjaar))}`);
      const object = r.object as Row;
      assert(Number(object.oppervlakteM2) > 0, `oppervlakteM2: ${object.oppervlakteM2}`);
      assert(String(r.crs).length > 0 && Array.isArray(r.bron), "crs/bron missing");
    },
  },
  {
    name: "locate the Dam point: buurt BU0363AD05",
    async run() {
      const r = await obj("pdok_locate", { locatie: "52.3731,4.8926" });
      const gebied = r.gebied as Row;
      assert((gebied.buurt as Row | null)?.code === "BU0363AD05", `buurt: ${JSON.stringify(gebied.buurt)}`);
      assert((gebied.gemeente as Row | null)?.naam === "Amsterdam", `gemeente: ${JSON.stringify(gebied.gemeente)}`);
    },
  },
  {
    name: "parcel at Dam 1",
    async run() {
      const r = await obj("pdok_parcel", { locatie: "Dam 1, Amsterdam" });
      const list = rows(r.percelen);
      assert(list.some((p) => String(p.identificatie).startsWith("ASD04-")), `no ASD04- parcel: ${JSON.stringify(list.map((p) => p.identificatie))}`);
    },
  },
  {
    name: "features: panden around Dam 1",
    async run() {
      const r = await obj("pdok_features", { collectie: "pand", bij: "Dam 1, Amsterdam", limit: 5 });
      const list = rows(r.items);
      assert(list.length > 0 && list.length <= 5, `items: ${list.length}`);
      assert(list.every((x) => x.identificatie), "item without identificatie");
    },
  },
  {
    name: "address without comma: 'Damrak 1 Amsterdam' is exact, not approximate",
    async run() {
      for (const input of ["Damrak 1 Amsterdam", "1012JS 1 Amsterdam"]) {
        const r = await obj("pdok_address", { adres: input });
        assert(r.benadering === undefined, `${input}: benadering ${r.benadering}`);
        assert(String((r.adres as Row).weergavenaam).includes("Amsterdam"), `${input}: ${JSON.stringify(r.adres)}`);
      }
    },
  },
  {
    name: "a letter that does not exist is an input error, not another object",
    async run() {
      await rejects(obj("pdok_address", { adres: "Oudegracht 99A, Utrecht" }), /no 99A/);
      await rejects(obj("pdok_parcel", { locatie: "ASD04 F 99999999" }), /perceel not found/);
    },
  },
  {
    name: "features: the pand around Dam 1 comes first (distance to the outline), without demolished objects",
    async run() {
      const r = await obj("pdok_features", { collectie: "pand", bij: "Dam 1, Amsterdam", straalM: 50, limit: 20 });
      const list = rows(r.items);
      assert(list[0]?.identificatie === "0363100012168052" && list[0]?.bouwjaar === 1914 && list[0]?.afstandM === 0, `first: ${JSON.stringify(list[0])}`);
      assert(list.every((x) => !/gesloopt|Niet gerealiseerd|ten onrechte/.test(String(x.status))), `status: ${JSON.stringify(list.map((x) => x.status))}`);
    },
  },
  {
    name: "features: a landmark is no centre",
    async run() {
      await rejects(obj("pdok_features", { collectie: "pand", bij: "Martinitoren, Groningen" }), /not an address/);
    },
  },
  {
    name: "parcel by aanduiding with a place tail",
    async run() {
      const r = await obj("pdok_parcel", { locatie: "ASD04 F 6417, Amsterdam" });
      assert(rows(r.percelen)[0]?.identificatie === "ASD04-F-6417", JSON.stringify(r.percelen));
    },
  },
  {
    name: "a misspelt street never answers with the same number elsewhere; a postcode needs its letters",
    async run() {
      const typo = await obj("pdok_address", { adres: "Oudegrach 99, Utrecht" });
      assert(typo.benadering === true && (typo.adres as Row).weergavenaam === "Oudegracht 99, 3511AE Utrecht", JSON.stringify(typo.adres));
      await rejects(obj("pdok_address", { adres: "Xyzzystraat 99, Utrecht" }), /address not found/);
      for (const tool of ["pdok_address", "pdok_parcel", "pdok_locate"]) {
        await rejects(obj(tool, tool === "pdok_address" ? { adres: "3511 99" } : { locatie: "3511 99" }), /a postcode needs its two letters/);
      }
    },
  },
  {
    name: "the output format goes back in: 'Dam 1, 1012JS Amsterdam' and 'Nieuwegracht 56C-1, 3512LT Utrecht'",
    async run() {
      for (const input of ["Dam 1, 1012JS Amsterdam", "Nieuwegracht 56C-1, 3512LT Utrecht"]) {
        const r = await obj("pdok_address", { adres: input });
        assert(r.benadering === undefined && (r.adres as Row).weergavenaam === input, `${input}: ${JSON.stringify(r.adres)}`);
      }
    },
  },
  {
    name: "'1-H' is a letter or a toevoeging; a toevoeging 1 is also stored as 01",
    async run() {
      const h = await obj("pdok_address", { adres: "F.C. Dondersstraat 1-H, Amsterdam" });
      assert(h.benadering === undefined, JSON.stringify(h.adres));
      const g = await obj("pdok_address", { adres: "Dam 1B-1, Goes" });
      assert(/^Dam 1B-0?1,/.test(String((g.adres as Row).weergavenaam)), JSON.stringify(g.adres));
    },
  },
];
