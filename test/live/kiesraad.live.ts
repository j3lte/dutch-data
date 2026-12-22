/**
 * Live smoke tests against verkiezingsuitslagen.nl and data.overheid.nl (network). Not part of `bun test`:
 *   CACHE_DIR=$(mktemp -d) bun run test:live kiesraad
 * The JSON routes are undocumented, so each is watched here; so are the site's TLS chain (ca.ts) and the seed.
 */
import { connect, rootCertificates } from "node:tls";
import { parseList } from "../../scripts/kiesraad-elections.ts";
import { INTERMEDIATES } from "../../src/sources/kiesraad/ca.ts";
import { ELECTIONS } from "../../src/sources/kiesraad/elections.ts";
import { assert, callTool, rejects, type LiveCase } from "./index.ts";

const HOST = "www.verkiezingsuitslagen.nl";
const ISSUER = "Sectigo Public Server Authentication CA DV R36";

interface Result {
  gebied: { code?: string; naam: string };
  opkomst?: { opkomstPct: number | null; geldig: number | null };
  lijsten: { lijst: string; stemmen: number; zetels: number | null }[];
  kandidaten?: { naam: string; stemmen: number; gekozen: boolean }[];
  opmerking?: string;
}

async function call<T>(name: string, input: Record<string, unknown>): Promise<T> {
  return (await callTool(name, input)) as T;
}

/** The issuer of the site's certificate, or the error of a handshake that trusts `ca` (default: the runtime's). */
function handshake(ca?: string[]): Promise<{ issuer: string } | { error: string }> {
  return new Promise((resolve) => {
    const socket = connect({ host: HOST, port: 443, servername: HOST, ...(ca ? { ca } : {}) });
    socket.on("secureConnect", () => {
      resolve({ issuer: String(socket.getPeerCertificate().issuer?.CN) });
      socket.destroy();
    });
    socket.on("error", (e: Error & { code?: string }) => resolve({ error: e.code ?? e.message }));
  });
}

export const cases: LiveCase[] = [
  {
    name: "kiesraad: the site still needs the intermediate in ca.ts, and it still is the right one",
    async run() {
      const plain = await handshake();
      assert("error" in plain, "the site's chain verifies without help now: remove src/sources/kiesraad/ca.ts and RequestSpec.intermediates");
      const completed = await handshake([...rootCertificates, ...INTERMEDIATES]);
      assert("issuer" in completed, `the certificate does not verify with ca.ts (${"error" in completed ? completed.error : ""}): the site's issuer changed; replace the intermediate in src/sources/kiesraad/ca.ts with the one in the certificate's AIA URL`);
      assert(completed.issuer === ISSUER, `issuer is now ${completed.issuer}: replace or remove src/sources/kiesraad/ca.ts`);
    },
  },
  {
    name: "kiesraad: the seed has every election of the site's first list page",
    async run() {
      const res = await fetch(`https://${HOST}/Verkiezingen/index/1`, { tls: { ca: [...rootCertificates, ...INTERMEDIATES] } } as RequestInit);
      const listed = parseList(await res.text());
      assert(listed.length > 0, "the list page has no elections: its markup changed");
      const known = new Set(ELECTIONS.map((e) => e.code));
      const missing = listed.filter((e) => !known.has(e.code)).map((e) => e.code);
      assert(!missing.length, `seed is behind, run bun scripts/kiesraad-elections.ts: ${missing.join(", ")}`);
    },
  },
  {
    name: "kiesraad_results: Nederland, a gemeente and a party's candidates (detailJson, export, KandidaatJson)",
    async run() {
      const nl = await call<Result>("kiesraad_results", { verkiezing: "TK20251029", kandidaten: "D66", max: 3 });
      assert(nl.opkomst?.geldig === 10_571_990, `TK2025 valid votes: ${nl.opkomst?.geldig}`);
      assert(nl.lijsten[0]?.zetels === 26 && nl.kandidaten?.[0]?.gekozen === true, `D66: ${JSON.stringify(nl.lijsten[0])}`);
      const enschede = await call<Result>("kiesraad_results", { verkiezing: "TK20251029", gemeente: "Enschede" });
      assert(enschede.gebied.code === "GM0153" && enschede.opkomst?.opkomstPct === 73.3, `Enschede: ${JSON.stringify(enschede.opkomst)}`);
    },
  },
  {
    name: "kiesraad_municipalities: the chart route has turnout per gemeente",
    async run() {
      const r = await call<{ gemeenten: { code: string; opkomstPct: number }[] }>("kiesraad_municipalities", { verkiezing: "TK20251029", top: 3 });
      assert(r.gemeenten.length === 3 && r.gemeenten[0]!.opkomstPct > 50 && /^GM\d{4}$/.test(r.gemeenten[0]!.code), JSON.stringify(r.gemeenten));
    },
  },
  {
    name: "kiesraad_trend: a gemeente over two elections",
    async run() {
      const r = await call<{ rijen: unknown[] }>("kiesraad_trend", { gemeente: "Enschede", partijen: ["VVD"], van: 2023 });
      assert(r.rijen.length >= 2, JSON.stringify(r.rijen));
    },
  },
  {
    name: "kiesraad_polling_stations: the catalogue and the ZIP on data.overheid.nl",
    async run() {
      const r = await call<{ aantalStembureaus: number; stembureaus: unknown[] }>("kiesraad_polling_stations", { gemeente: "Enschede", verkiezing: "TK20251029", top: 3 });
      assert(r.aantalStembureaus === 86 && r.stembureaus.length === 3, `stations: ${r.aantalStembureaus}`);
    },
  },
  {
    name: "kiesraad: an election the site does not have is a usage error",
    async run() {
      await rejects(callTool("kiesraad_results", { verkiezing: "TK20990101" }), /no results for TK20990101/);
    },
  },
];
