/**
 * The entity answers reduced to what raad_document shows. This reduced value is what the cache stores (never the raw
 * answer: a meeting is 170 kB, most of it fields we never show).
 */
import { dayOfIso } from "./day.ts";
import { orgTypeOf, pdfLink } from "./ids.ts";

type Obj = Record<string, unknown>;

export interface Meta {
  id: string;
  soort: string;
  titel: string | null;
  organisatie: string | null;
  orgType: string | null;
  datum: string | null;
  vergadering: string | null;
  bronUrl: string | null;
}

export interface Fractie {
  fractie: string;
  voor: number;
  tegen: number;
}

export interface Stem {
  naam: string | null;
  fractie: string | null;
  stem: string | null;
}

export interface Motie {
  naam: string | null;
  soort: string | null;
  status: string | null;
  uitkomst: string | null;
  voor: number | null;
  tegen: number | null;
}

export interface MotionDetail extends Motie {
  perFractie: Fractie[];
  stemverklaring: string | null;
}

export interface AgendaItem {
  nr: string | number | null;
  titel: string | null;
  documenten: { id: string; naam: string | null }[];
}

export interface Opname {
  id: string;
  type: string | null;
  duurMin: number | null;
  transcript: boolean;
  hoofdstukken: number;
  streamUrl: string | null;
}

export interface Segment {
  opname: string;
  /** Start in seconds. */
  s: number;
  t: string;
}

export type Shaped =
  | { kind: "document"; meta: Meta; pdf: string | null; text: string }
  | { kind: "motion"; meta: Meta; motie: MotionDetail; stemmen: Stem[]; documentId: string | null; pdf: string | null; text: string }
  | { kind: "meeting"; meta: Meta; agenda: AgendaItem[]; moties: (Motie & { id: string })[]; opnames: Opname[]; segments: Segment[] }
  | { kind: "recording"; meta: Meta }
  | { kind: "other"; meta: Meta };

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/** Text to search in: composed characters, so folding keeps its positions (find.ts). */
function text(v: unknown): string {
  return (str(v) ?? "").normalize("NFC");
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function list(v: unknown): Obj[] {
  return Array.isArray(v) ? (v.filter((x) => typeof x === "object" && x !== null) as Obj[]) : [];
}

function obj(v: unknown): Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {};
}

/** The source's own link, as given; a space in it is encoded so it survives being pasted. */
function bronUrl(v: unknown): string | null {
  const s = str(v);
  return s?.includes(" ") ? encodeURI(s) : s;
}

const SOORT: Readonly<Record<string, string>> = { Document: "document", Motion: "motie", Meeting: "vergadering", Recording: "opname" };

function metaOf(r: Obj): Meta {
  const id = str(r.entityId) ?? "";
  const type = str(r.entityType) ?? "";
  return {
    id,
    soort: SOORT[type] ?? (type.toLowerCase() || "onbekend"),
    titel: str(r.title),
    organisatie: str(r.organization),
    orgType: orgTypeOf(id),
    datum: dayOfIso(str(r.sortDate)),
    vergadering: str(r.meetingId),
    bronUrl: bronUrl(r.sourceUrl),
  };
}

const NO_GROUP = "(no fractie)";

/** Votes per fractie, sorted by name; only voor and tegen are counted. One pass over the votes, one sort. */
export function perFractie(votes: readonly Obj[]): Fractie[] {
  const by = new Map<string, Fractie>();
  for (const v of votes) {
    const name = str(v.group_name) ?? NO_GROUP;
    const row = by.get(name) ?? { fractie: name, voor: 0, tegen: 0 };
    if (v.option === "voor") row.voor++;
    else if (v.option === "tegen") row.tegen++;
    by.set(name, row);
  }
  return [...by.values()].sort((a, b) => (a.fractie < b.fractie ? -1 : a.fractie > b.fractie ? 1 : 0));
}

function counts(m: Obj, votes: readonly Obj[]): { voor: number | null; tegen: number | null } {
  const tally = obj(m.tally);
  const voor = num(tally.in_favour);
  const tegen = num(tally.against);
  if (voor !== null || tegen !== null) return { voor, tegen };
  if (votes.length === 0) return { voor: null, tegen: null };
  const rows = perFractie(votes);
  return { voor: rows.reduce((n, r) => n + r.voor, 0), tegen: rows.reduce((n, r) => n + r.tegen, 0) };
}

function motie(m: Obj): Motie {
  return {
    naam: str(m.name),
    soort: str(m.motion_type),
    status: str(m.status),
    uitkomst: str(m.result),
    ...counts(m, list(m.votes)),
  };
}

function stemmen(votes: readonly Obj[]): Stem[] {
  return votes.map((v) => ({ naam: str(v.voter_name), fractie: str(v.group_name), stem: str(v.option) }));
}

function shapeDocument(r: Obj, meta: Meta): Shaped {
  return { kind: "document", meta, pdf: str(r.downloadUrl) || str(r.pdfUrl) ? pdfLink(meta.id) : null, text: text(r.markdownText) };
}

function shapeMotion(r: Obj, meta: Meta): Shaped {
  const m = obj(r.motion);
  const votes = list(m.votes);
  const doc = str(r.pdfEntityId);
  return {
    kind: "motion",
    meta,
    motie: { ...motie(m), perFractie: perFractie(votes), stemverklaring: str(m.vote_summary) },
    stemmen: stemmen(votes),
    documentId: doc,
    pdf: doc ? pdfLink(doc) : null,
    text: text(r.markdownText),
  };
}

function agendaItem(a: Obj): AgendaItem {
  return {
    nr: str(a.number) ?? num(a.order),
    titel: str(a.title),
    documenten: list(a.documents).flatMap((d) => (str(d.id) ? [{ id: str(d.id) as string, naam: str(d.name) }] : [])),
  };
}

function opname(r: Obj): Opname {
  const secs = num(r.duration_seconds);
  return {
    id: str(r.id) ?? "",
    type: str(r.media_type),
    duurMin: secs === null ? null : Math.round(secs / 60),
    transcript: list(r.segments).length > 0,
    hoofdstukken: list(r.chapters).length,
    streamUrl: str(r.stream_url),
  };
}

function segmentsOf(recordings: readonly Obj[]): Segment[] {
  return recordings.flatMap((r) => list(r.segments).flatMap((s) => (str(s.text) ? [{ opname: str(r.id) ?? "", s: num(s.start_seconds) ?? 0, t: text(s.text) }] : [])));
}

function shapeMeeting(r: Obj, meta: Meta): Shaped {
  const recordings = list(r.recordings);
  return {
    kind: "meeting",
    meta,
    agenda: list(r.agenda).map(agendaItem),
    moties: list(r.motions).map((m) => ({ id: str(m.id) ?? "", ...motie(m) })),
    opnames: recordings.map(opname),
    segments: segmentsOf(recordings),
  };
}

type Shaper = (r: Obj, meta: Meta) => Shaped;

/** One shaper per entity type (a type we do not read becomes `other`). */
const SHAPERS: ReadonlyMap<string, Shaper> = new Map<string, Shaper>([
  ["Document", shapeDocument],
  ["Motion", shapeMotion],
  ["Meeting", shapeMeeting],
  ["Recording", (_r, meta) => ({ kind: "recording", meta })],
]);

export function shapeEntity(raw: unknown): Shaped {
  const r = obj(raw);
  const meta = metaOf(r);
  const shaper = SHAPERS.get(str(r.entityType) ?? "");
  return shaper ? shaper(r, meta) : { kind: "other", meta };
}
