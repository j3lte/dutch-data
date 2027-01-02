/**
 * The reads of the two APIs, each reduced to what a tool shows and cached that way. A reply without its list is an
 * outage: neither API says "none" by leaving the answer out, except that Presenteren drops an empty list and then says
 * `totalElements: 0`.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { UpstreamError } from "../../core/errors.ts";
import { cacheKey } from "../../lib/cache-key.ts";
import { items } from "../../lib/items.ts";
import { reduceAnnotations, type Annotations } from "./annotations.ts";
import { getPlannen, getPresenteren, objectsWith, outage, plansAt, searchPlannen, searchPresenteren, SOURCE, type DsoError, type DsoServices, type Geometry, type PresenterenBody } from "./client.ts";
import { toDraft, type Draft } from "./drafts.ts";
import { str } from "./json.ts";
import { usableLink } from "./links.ts";
import { reduceTexts, type PlanText } from "./plan-text.ts";
import { ponsBoxes, toPlan, type Plan, type PonsBoxes } from "./plans.ts";
import { reduceStructure, type Structure } from "./structure.ts";
import { slimObjects } from "./zoning.ts";

/** A read that is cached. */
export type DsoFn<A> = Effect.fn.Return<A, DsoError, DsoServices | Cache>;
/** The requests behind one: nothing is cached inside them. */
type Fetched<A> = Effect.fn.Return<A, DsoError, DsoServices>;

const HOUR = 3_600;
const DAY = 24 * HOUR;
export const TTL = { atPoint: 6 * HOUR, drafts: HOUR, annotations: DAY, regeling: DAY, structure: 30 * DAY, objects: 7 * DAY, texts: 30 * DAY, cutTexts: 600 } as const;

const PATH_SIGNS = /[/-]/g;
const MAX_PAGES = 5;
const MAX_TEXT_PAGES = 30;
/** Named in the error of a reply that can not be read; the request's own URL holds nothing the reader needs. */
const P_URL = "https://service.omgevingswet.overheid.nl";
const R_URL = "https://ruimte.omgevingswet.overheid.nl";

function cached<A, R>(kind: string, of: unknown, ttlSeconds: number, fetch: Effect.Effect<A, DsoError, R>, valid?: (value: A) => boolean) {
  return Effect.flatMap(Cache, (cache) => cache.cached({ source: SOURCE, key: cacheKey(kind, JSON.stringify(of)), ttlSeconds, valid }, fetch));
}

export interface Listed<A> {
  rows: A[];
  /** False when the page limit left some unread. */
  compleet: boolean;
}

interface PPage {
  _embedded?: Record<string, unknown>;
  page?: { totalElements?: number; totalPages?: number };
}

interface PList {
  pages: PPage[];
  compleet: boolean;
}

function listOfPage(reply: PPage, list: string): object[] | undefined {
  const rows = reply?._embedded?.[list];
  if (Array.isArray(rows)) return items(rows);
  return reply?.page?.totalElements === 0 ? [] : undefined;
}

const presenterenPages = Effect.fn("dso.presenterenPages")(function* (path: string, list: string, body: PresenterenBody, query: Record<string, string>): Fetched<PList> {
  const pages: PPage[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const reply = (yield* searchPresenteren([path], body, { ...query, ...(page > 1 ? { page: String(page) } : {}) })) as PPage;
    const rows = listOfPage(reply, list);
    if (!rows) return yield* Effect.fail(outage(P_URL, `the API answered without its list of ${list}`));
    // rows without a number of pages may be one page of many
    const last = reply.page?.totalPages ?? (rows.length ? undefined : 0);
    if (last === undefined) return yield* Effect.fail(outage(P_URL, `the API answered without its number of pages of ${list}`));
    pages.push(reply);
    if (page >= last) return { pages, compleet: true };
  }
  return { pages, compleet: false };
});

/** A document in force, as far as a list shows it. */
export interface Doc {
  id: string;
  soort: string;
  titel: string;
  van: string;
  versie?: number;
  sinds?: string;
  /** The day this version comes into force. */
  inwerking?: string;
  /** The day this version ends: often a newer one takes over then, but it can also just lapse. */
  tot?: string;
  expressionId: string;
  link?: string;
}

/** The fields of a document that every answer about it shows. */
export function docFields({ id, soort, titel, versie, sinds, tot }: Doc) {
  return { id, soort, titel, ...(versie === undefined ? {} : { versie }), ...(sinds ? { sinds } : {}), ...(tot ? { tot } : {}) };
}

/** For the tools that show the content of one version. */
export function validUntil({ tot }: Doc): string[] {
  return tot ? [`This version is valid until ${tot}.`] : [];
}

/** Which version of a document this is: the key of its text in the cache. */
export function versionOf({ id, expressionId, versie, sinds }: Doc): string {
  return expressionId || `${id}@${versie ?? ""}@${sinds ?? ""}`;
}

export interface DocList {
  docs: Doc[];
  pons: PonsBoxes;
  compleet: boolean;
}

interface Regeling {
  identificatie?: string;
  expressionId?: string;
  type?: { waarde?: string };
  citeerTitel?: string;
  opschrift?: string;
  officieleTitel?: string;
  aangeleverdDoorEen?: { naam?: string };
  geregistreerdMet?: { versie?: number; beginGeldigheid?: string; eindGeldigheid?: string; beginInwerking?: string };
  publicatieID?: string;
}

function toDoc(r: Regeling): Doc {
  const { versie, beginGeldigheid, eindGeldigheid, beginInwerking } = r.geregistreerdMet ?? {};
  const inwerking = beginInwerking || beginGeldigheid;
  const link = usableLink(r.publicatieID);
  return {
    id: str(r.identificatie),
    soort: str(r.type?.waarde),
    titel: str(r.citeerTitel) || str(r.opschrift) || str(r.officieleTitel),
    van: str(r.aangeleverdDoorEen?.naam),
    ...(versie === undefined ? {} : { versie }),
    ...(beginGeldigheid ? { sinds: beginGeldigheid } : {}),
    ...(inwerking ? { inwerking } : {}),
    ...(eindGeldigheid ? { tot: eindGeldigheid } : {}),
    expressionId: str(r.expressionId),
    ...(link ? { link } : {}),
  };
}

/** The documents at a place, or of a bevoegd gezag, with the boxes around any pons of them. */
export function documentList(body: PresenterenBody, today: string) {
  const fetch = Effect.map(presenterenPages("regelingen", "regelingen", body, { size: "200", _expand: "true" }), ({ pages, compleet }): DocList => {
    const boxes = pages.map(ponsBoxes);
    return {
      docs: pages.flatMap((p) => (listOfPage(p, "regelingen") ?? []) as Regeling[]).map(toDoc),
      pons: { boxes: boxes.flatMap((b) => b.boxes), zonderBox: boxes.some((b) => b.zonderBox) },
      compleet,
    };
  });
  return cached("documents", [body, today], TTL.atPoint, fetch);
}

/** The same day two years on; 29 February becomes the 28th, which every year has. */
export function twoYearsOn(today: string): string {
  return `${Number(today.slice(0, 4)) + 2}${today.slice(4).replace("-02-29", "-02-28")}`;
}

/** The documents as they will be two years ahead: what is decided and not in force yet is among them. */
export function laterList(body: PresenterenBody, today: string) {
  const day = twoYearsOn(today);
  const query = { size: "200", ...onDay(day) };
  const fetch = Effect.map(presenterenPages("regelingen", "regelingen", body, query), ({ pages, compleet }): Listed<Doc> => ({
    rows: pages.flatMap((p) => (listOfPage(p, "regelingen") ?? []) as Regeling[]).map(toDoc),
    compleet,
  }));
  return cached("later", [body, day], TTL.atPoint, fetch);
}

export function draftList(body: PresenterenBody, today: string) {
  const fetch = Effect.map(presenterenPages("ontwerpregelingen", "ontwerpregelingen", body, { size: "200" }), ({ pages, compleet }): Listed<Draft> => ({
    rows: pages.flatMap((p) => listOfPage(p, "ontwerpregelingen") ?? []).map((d) => toDraft(d, today)),
    compleet,
  }));
  return cached("drafts", [body, today], TTL.drafts, fetch);
}

/** A document's id as the path of Presenteren takes it: `_` for each slash and each hyphen. */
export function uriOf(id: string): string {
  return id.replace(PATH_SIGNS, "_");
}

/** The version in force and in effect on `day`. */
function onDay(day: string): { geldigOp: string; inWerkingOp: string } {
  return { geldigOp: day, inWerkingOp: day };
}

export interface ReadDoc {
  doc: Doc;
  /** The day it was found on, which its text is asked for too: today, or two years ahead. */
  peildag: string;
}

const docOn = Effect.fn("dso.documentOn")(function* (id: string, day: string): Fetched<ReadDoc> {
  const reply = yield* getPresenteren(["regelingen", uriOf(id)], onDay(day));
  const doc = toDoc((reply ?? {}) as Regeling);
  if (!doc.id || !doc.expressionId) return yield* Effect.fail(outage(P_URL, "the API answered without the document"));
  return { doc, peildag: day };
});

/** A document that is not found today can be one that is decided and not in force yet: asked once more, ahead. */
export function documentById(id: string, today: string) {
  const fetch = docOn(id, today).pipe(
    Effect.catchIf(
      (e) => e instanceof UpstreamError && e.status === 404,
      () => docOn(id, twoYearsOn(today)),
    ),
  );
  // the day is in the key on purpose: an answer about today is never built from yesterday's reply, also not as a fallback
  return cached("document", [id, today], TTL.regeling, fetch);
}

export function annotationsAt(doc: Doc, geometry: Geometry, day: string) {
  const search = searchPresenteren(["regelingen", uriOf(doc.id), "regeltekstannotaties"], { geometrie: geometry }, { locatieSelectie: "primair", ...onDay(day) });
  const fetch = Effect.flatMap(search, (reply): Effect.Effect<Annotations, UpstreamError> => {
    const got = reply as { _links?: unknown; geselecteerdeLocatieRefs?: unknown } | undefined;
    return got?._links || Array.isArray(got?.geselecteerdeLocatieRefs) ? Effect.succeed(reduceAnnotations(reply)) : Effect.fail(outage(P_URL, "the API answered without annotations"));
  });
  return cached("annotations", [versionOf(doc), geometry, day], TTL.annotations, fetch);
}

/** The text of one version: kept long, as a version does not change. */
export function structureOf(doc: Doc, day: string) {
  const fetch = Effect.flatMap(getPresenteren(["regelingen", uriOf(doc.id), "documentstructuur"], onDay(day)), (reply): Effect.Effect<Structure, UpstreamError> => {
    const structure = reduceStructure(reply);
    return structure.delen.length ? Effect.succeed(structure) : Effect.fail(outage(P_URL, "the API answered without the text of the document"));
  });
  return cached("structure", versionOf(doc), TTL.structure, fetch);
}

interface RPage {
  _embedded?: Record<string, unknown>;
  _links?: { next?: unknown };
}

const planPages = Effect.fn("dso.planPages")(function* (geometry: Geometry, replaced: boolean): Fetched<Listed<Plan>> {
  // what a pons replaces can only be in force and binding; everything else is one question, split by `planGroups`
  const query: Record<string, string> = replaced ? { regelStatus: "geldend", regelBinding: "burgerbindend", ponsOmgevingsplan: "true" } : { regelStatus: "geldend,in ontwikkeling" };
  const rows: Plan[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const reply = (yield* searchPlannen(["plannen"], plansAt(geometry), { pageSize: "100", ...query, ...(page > 1 ? { page: String(page) } : {}) })) as RPage;
    const plans = reply?._embedded?.plannen;
    if (!Array.isArray(plans)) return yield* Effect.fail(outage(R_URL, "the API answered without its list of plannen"));
    rows.push(...items(plans).map(toPlan));
    if (!reply._links?.next) return { rows, compleet: true };
  }
  return { rows, compleet: false };
});

/** The old plans at a place, in force and in development; with `replaced` those that the omgevingsplan has replaced there (pons). */
export function planList(geometry: Geometry, replaced = false) {
  return cached("plans", [geometry, replaced], TTL.atPoint, planPages(geometry, replaced));
}

export function planById(id: string) {
  const fetch = Effect.flatMap(getPlannen(["plannen", id]), (reply) => {
    const plan = toPlan(reply);
    return plan.id ? Effect.succeed(plan) : Effect.fail(outage(R_URL, "the API answered without the plan"));
  });
  return cached("plan", id, TTL.atPoint, fetch);
}

export function planObjects(id: string, relation: "intersects" | "contains", geometry: Geometry) {
  const fetch = Effect.flatMap(searchPlannen(["plannen", id, "planobjecten"], objectsWith(relation, geometry)), (reply) => {
    const slim = slimObjects(reply);
    return slim ? Effect.succeed(slim) : Effect.fail(outage(R_URL, "the API answered without planobjecten"));
  });
  return cached("objects", [id, relation, geometry], TTL.objects, fetch);
}

const textPages = Effect.fn("dso.textPages")(function* (id: string): Fetched<PlanText> {
  const pages: RPage[] = [];
  for (let page = 1; page <= MAX_TEXT_PAGES; page++) {
    const reply = (yield* getPlannen(["plannen", id, "teksten"], { pageSize: "100", ...(page > 1 ? { page: String(page) } : {}) })) as RPage;
    if (!Array.isArray(reply?._embedded?.teksten)) return yield* Effect.fail(outage(R_URL, "the API answered without its list of teksten"));
    pages.push(reply);
    if (!reply._links?.next) break;
  }
  // a last page with a next link makes `compleet` false
  return reduceTexts(pages);
});

/** A whole text is kept long; one with a page missing only for a while, so that it is soon asked again. */
export function planText(id: string) {
  const fetch = cached("texts-cut", id, TTL.cutTexts, textPages(id));
  return cached("texts", id, TTL.texts, fetch, (text) => text.compleet);
}
