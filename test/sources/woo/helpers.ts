/** Shared by the woo tests: fixtures (trimmed real answers, 2026-12-22), a fake open.overheid.nl and a tool caller. */
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import { runTool } from "../../../src/core/runner.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { makePdfTextLayer, type PdfTextOptions } from "../../../src/sources/tk/files.ts";
import { tools } from "../../../src/sources/woo/tools.ts";
import { drive, json, runTest, text, type Route, type TestOptions } from "../../support/effect.ts";

export type Obj = Record<string, unknown>;

export const API = "/overheid/openbaarmakingen/api/v0";
export const PDF_ID = "5d2eaf08-a43f-4916-8ecd-367bbef99acb";
export const OEP_ID = "oep-ob-c4d5ef7d39120cb2bce70c5d8b1a269f18c193d9";
export const HARVESTER_ID = "woo-idx-69448053fc0f2644d0eabb8ef2938c672b9d729a";
export const OEP_PDF = "https://repository.overheid.nl/frbr/officielepublicaties/gmb/2026/gmb-2026-589149/1/pdf/gmb-2026-589149.pdf";

export function fixture<T = Obj>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../../fixtures/woo/${name}`, import.meta.url), "utf8")) as T;
}

export interface Detail {
  document: Obj;
  versies: { bestanden: Obj[]; [k: string]: unknown }[];
  plooiIntern: Obj;
}

export const FACETS = fixture<{ totaal: number; filters: Record<string, { naam: string; aantal: number }[]> }>("facets.json");
export const SEARCH = fixture<{ totaal: number; resultaten: Obj[]; filters: Obj }>("search.json");
export const DETAIL = fixture<Detail>("detail-aanleverloket.json");
export const DETAIL_OEP = fixture<Detail>("detail-oep.json");
export const DETAIL_HARVESTER = fixture<Detail>("detail-harvester.json");

const DETAILS: Record<string, Detail> = { [PDF_ID]: DETAIL, [OEP_ID]: DETAIL_OEP, [HARVESTER_ID]: DETAIL_HARVESTER };

/** A detail fixture with its file list replaced. */
export function withFiles(detail: Detail, bestanden: Obj[]): Detail {
  return { ...detail, versies: [{ ...detail.versies[0], bestanden }] };
}

/** The fake PDF bytes: the reader in `reader()` gives back what follows the header. */
export function pdf(body: string): Response {
  return new Response(`%PDF-1.6\n${body}`, { headers: { "content-type": "application/pdf" } });
}

export interface Fake {
  /** Answer a search request (params) instead of the default. */
  search?: (params: URLSearchParams) => Response | undefined;
  /** Answer any other request. */
  other?: (url: URL) => Response | undefined;
}

export function wooRoute(fake: Fake = {}): Route {
  return (u: URL) => {
    const own = fake.other?.(u);
    if (own) return own;
    if (u.hostname === "repository.overheid.nl") return pdf("Ontwerp Warmteprogramma Utrecht");
    if (u.hostname !== "open.overheid.nl") return undefined;
    if (u.pathname === `${API}/zoek`) {
      const custom = fake.search?.(u.searchParams);
      if (custom) return custom;
      const unfiltered = [...u.searchParams.keys()].join() === "aantalResultaten";
      return json(unfiltered ? FACETS : SEARCH);
    }
    if (u.pathname.startsWith(`${API}/zoek/`)) {
      const d = DETAILS[u.pathname.slice(`${API}/zoek/`.length)];
      return d ? json(d) : text("", 404);
    }
    if (u.pathname.startsWith("/documenten/")) return pdf("Beantwoording vragen over het warmtenet");
    return undefined;
  };
}

export interface Reader {
  calls: number;
}

/** A PdfText layer with a fake built-in reader (no pdftotext): the text is the bytes after the header. */
export function reader(seen: Reader = { calls: 0 }, o: PdfTextOptions = {}) {
  return makePdfTextLayer({
    pdftotext: false,
    pdfJs: {
      pdfTextJs: (bytes) => {
        seen.calls++;
        return Promise.resolve(new TextDecoder().decode(bytes).slice("%PDF-1.6\n".length));
      },
    },
    ...o,
  });
}

export function tool(name: string): ToolDef {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t;
}

/** Decode like the CLI, then run the handler. */
export function callE(name: string, input: Obj = {}): Effect.Effect<Obj, unknown, ToolServices> {
  const t = tool(name);
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Obj, unknown, ToolServices>);
}

export function viaRunner(name: string, input: Obj) {
  return runTool(tool(name), input, { decode: true, deadline: false, format: "json" });
}

export function call(name: string, input: Obj, fake: Fake = {}, o: TestOptions = {}): Promise<Obj> {
  return runTest(drive(callE(name, input)).pipe(Effect.provide(reader())), { route: wooRoute(fake), clock: "test", ...o });
}

export function fails(name: string, input: Obj, fake: Fake = {}): Promise<{ message: string; hint?: string; _tag: string }> {
  return runTest(Effect.flip(drive(callE(name, input))).pipe(Effect.provide(reader())), { route: wooRoute(fake), clock: "test" }) as Promise<{ message: string; hint?: string; _tag: string }>;
}
