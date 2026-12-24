/**
 * Live smoke tests against the BWB SRU (zoekservice.overheid.nl) and the BWB repository (network).
 * `CACHE_DIR=$(mktemp -d) bun run test:live wetten [case]`.
 *
 * "index build (slow)" runs `dutch-data wetten index` against the real SRU (23 pages, ~70 MB, about a minute); the cases
 * after it check that wetten_search answers from that index. Skip them with a case filter (`bun run test:live wetten text`).
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { USER_AGENT } from "../../src/version.ts";
import { callTool, closeTools } from "../support/call-tool.ts";
import { assert, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

// callTool runs in CLI mode: with an empty index a call would spawn the index child as `<argv[0]> <argv[1]> wetten
// index`, and argv[1] here is test/live/index.ts, which would start this suite again. Automatic builds off (the
// "index build" case builds by hand, which WETTEN_INDEX=off allows); a runtime made by an earlier source's cases read the env
// before this line, so drop it and let the next call build one that sees it.
process.env.WETTEN_INDEX = "off";
await closeTools();

const ROOT = join(import.meta.dirname, "..", "..");

async function obj(name: string, input: Record<string, unknown>): Promise<Row> {
  return (await callTool(name, input)) as Row;
}

function rows(x: unknown): Row[] {
  assert(Array.isArray(x), "expected an array");
  return x as Row[];
}

function notes(o: Row): string[] {
  return Array.isArray(o.let) ? (o.let as string[]) : [];
}

export const cases: LiveCase[] = [
  {
    name: "text Awb 3:4",
    async run() {
      const o = await obj("wetten_text", { wet: "Awb", artikel: "3:4" });
      assert(o.bwb_id === "BWBR0005537", `bwb_id ${o.bwb_id}`);
      const a = rows(o.artikelen)[0];
      assert(a?.artikel === "3:4", `artikel ${a?.artikel}`);
      assert(String(a.tekst).includes("belangen"), "3:4 mentions belangen");
      assert(/^\d{4}-\d{2}-\d{2}_\d+$/.test(String(o.versie)), `versie ${o.versie}`);
      assert(Date.parse(String(o.opgehaald_op)) <= Date.now(), `opgehaald_op ${o.opgehaald_op}`);
      const url = /^https:\/\/wetten\.overheid\.nl\/jci1\.3:c:BWBR0005537&artikel=3:4&z=\d{4}-\d{2}-\d{2}&g=(\d{4}-\d{2}-\d{2})$/.exec(String(a.url));
      assert(url?.[1] === o.versie_geldig_vanaf, `url ${a.url}`);
    },
  },
  {
    // the site must accept the link as made: a redirect to the version's page, not a 400 (the page is not fetched)
    name: "text url is accepted by the site",
    async run() {
      const o = await obj("wetten_text", { wet: "Awb", artikel: "3:4" });
      const url = String(rows(o.artikelen)[0]?.url);
      const res = await fetch(url, { redirect: "manual", headers: { "user-agent": USER_AGENT } });
      await res.body?.cancel();
      assert(res.status >= 300 && res.status < 400, `${url}: HTTP ${res.status}`);
      const location = res.headers.get("location") ?? "";
      assert(location.includes("BWBR0005537"), `location ${location}`);
    },
  },
  {
    // a retroactive correction: the Awb of 2026-08-15 was corrected later, and z tells the two apart
    name: "text Awb corrected version with and without z",
    async run() {
      const link = "jci1.3:c:BWBR0005537&artikel=3:4&g=2026-08-20";
      const now = await obj("wetten_text", { wet: link });
      const then = await obj("wetten_text", { wet: link.replace("&g=", "&z=2026-08-20&g=") });
      assert(then.versie === "2026-08-15_0", `seen on 2026-08-20: ${then.versie}`);
      // the site reads a z without g as both dates
      const zOnly = await obj("wetten_text", { wet: link.replace("&g=", "&z=") });
      assert(zOnly.versie === then.versie, `z alone: ${zOnly.versie}`);
      assert(now.versie !== then.versie && String(now.versie).startsWith("2026-08-15_"), `today: ${now.versie}`);
      assert(String(rows(then.artikelen)[0]?.url).endsWith("&z=2026-08-15&g=2026-08-15"), `url ${rows(then.artikelen)[0]?.url}`);
    },
  },
  {
    // the Awb of 2026-08-15 has a later correction: an unconfirmed hit must link the version that was read
    name: "in_tekst url is the one wetten_text gave",
    async run() {
      const o = await obj("wetten_text", { wet: "Awb", artikel: "3:4", peildatum: "2026-08-20" });
      const s = await obj("wetten_search", { query: "rechtstreeks betrokken belangen", peildatum: "2026-08-20" });
      const hit = rows(s.in_tekst).find((h) => h.bwb_id === "BWBR0005537" && h.artikel === "3:4");
      const url = rows(o.artikelen)[0]?.url;
      assert(typeof url === "string" && hit?.url === url, `in_tekst ${hit?.url}, wetten_text ${url}`);
      assert(hit?.versie === o.versie, `in_tekst versie ${hit?.versie}, wetten_text ${o.versie}`);
    },
  },
  {
    name: "text BW 6:162",
    async run() {
      const o = await obj("wetten_text", { wet: "BW", artikel: "6:162" });
      assert(o.bwb_id === "BWBR0005289", `bwb_id ${o.bwb_id} (BW boek 6)`);
      const a = rows(o.artikelen)[0];
      assert(a !== undefined && /onrechtmatige daad/i.test(String(a.tekst)), "6:162 is the onrechtmatige daad");
    },
  },
  {
    name: "text Ow candidates",
    async run() {
      const o = await obj("wetten_text", { wet: "Ow" });
      const k = rows(o.kandidaten);
      assert(k.length >= 2, `${k.length} kandidaten`);
      for (const c of k) assert(/^BWBR\d{7}$/.test(String(c.bwb_id)), `bwb_id ${c.bwb_id}`);
    },
  },
  {
    name: "text Opiumwet 2 peildatum 2015",
    async run() {
      const o = await obj("wetten_text", { wet: "Opiumwet", artikel: "2", peildatum: "2015-01-01" });
      assert(String(o.versie_geldig_vanaf) <= "2015-01-01", `versie_geldig_vanaf ${o.versie_geldig_vanaf}`);
      assert(String(o.versie_geldig_tot) >= "2015-01-01", `versie_geldig_tot ${o.versie_geldig_tot}`);
      const a = rows(o.artikelen)[0];
      assert(a?.artikel === "2", `artikel ${a?.artikel}`);
      assert(String(a.url).endsWith(`&g=${o.versie_geldig_vanaf}`) && String(a.url).includes("&z="), `url ${a.url}`);
    },
  },
  {
    name: "search kinderopvang",
    async run() {
      const o = await obj("wetten_search", { query: "kinderopvang" });
      const top = rows(o.regelingen).slice(0, 3);
      assert(
        top.some((r) => r.titel === "Wet kinderopvang" || r.citeertitel === "Wet kinderopvang"),
        `top 3: ${top.map((r) => r.titel).join(" | ")}`,
      );
    },
  },
  {
    name: "index build (slow)",
    async run() {
      const r = spawnSync(process.execPath, [join(ROOT, "src", "main.ts"), "wetten", "index"], {
        env: process.env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
        timeout: 20 * 60_000,
      });
      assert(r.status === 0, `wetten index exit ${r.status}`);
      const m = /index: (\d+) regelingen/.exec(r.stdout);
      assert(m && Number(m[1]) > 20_000, `summary: ${r.stdout.trim()}`);
    },
  },
  {
    // after "index build (slow)": run on its own, it needs a CACHE_DIR that already holds a built index
    name: "kinderopvang from the index",
    async run() {
      const o = await obj("wetten_search", { query: "kinderopvang" });
      assert(!notes(o).some((n) => n.includes("live gezocht")), `answered live: ${notes(o).join(" | ")}`);
      // the near-title tier puts the law itself ahead of bm25's long "kinderopvangtoeslag" titles
      const titles = rows(o.regelingen).map((x) => x.titel);
      assert(titles.slice(0, 3).includes("Wet kinderopvang"), `top 3: ${titles.slice(0, 3).join(" | ")}`);
    },
  },
  {
    // the index holds no afkorting: a one-word query that names no row gets a live afkorting lookup, its hit first
    name: "Wvw from the index",
    async run() {
      const o = await obj("wetten_search", { query: "Wvw" });
      assert(!notes(o).some((n) => n.includes("live gezocht")), `answered live: ${notes(o).join(" | ")}`);
      const first = rows(o.regelingen)[0];
      assert(first?.bwb_id === "BWBR0006622", `first: ${first?.bwb_id} ${first?.titel}`);
    },
  },
];
