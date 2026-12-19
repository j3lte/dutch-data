/**
 * DD-API observation lists → rows. Missing values come as 999 999 999 (or more); a "latest" answer can carry series
 * that stopped years ago (Lobith Q has yearly maxima back to 1988), so a series far behind its location's newest is
 * dropped.
 */
import { amsterdamIso } from "../../lib/dates.ts";

export interface NowRow {
  locatie: string;
  naam: string;
  grootheid: string;
  procestype: string;
  waarde: number | null;
  eenheid: string;
  hoedanigheid: string | null;
  tijd: string;
}

export interface RawMeting {
  Tijdstip?: string;
  Meetwaarde?: { Waarde_Numeriek?: number | null };
  WaarnemingMetadata?: { Kwaliteitswaardecode?: string };
}
export interface RawWaarneming {
  Locatie?: { Code?: string; Naam?: string };
  AquoMetadata?: {
    Grootheid?: { Code?: string };
    Compartiment?: { Code?: string };
    /** Which substance or property: one answer can hold several (CONCTTE per stof). */
    Parameter?: { Code?: string };
    MeetApparaat?: { Code?: string };
    Hoedanigheid?: { Code?: string };
    Eenheid?: { Code?: string };
    ProcesType?: string;
    WaardeBepalingsMethode?: { Code?: string; Omschrijving?: string };
    WaardeBewerkingsMethode?: { Code?: string; Omschrijving?: string };
  };
  MetingenLijst?: RawMeting[];
}
interface RawAnswer {
  Succesvol?: boolean;
  Foutmelding?: string;
  Melding?: string;
  WaarnemingenLijst?: RawWaarneming[];
}

const MISSING = 999_999_999;
/** A series this far behind its location's newest is history, not "now". */
const STALE_MS = 2 * 86_400_000;

export function waarde(m: RawMeting): number | null {
  const v = m.Meetwaarde?.Waarde_Numeriek;
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) < MISSING ? v : null;
}

/** The message of a DD-API answer with `Succesvol: false`; undefined when it succeeded. */
export function ddapiFailure(raw: unknown): string | undefined {
  const a = (raw ?? {}) as RawAnswer;
  if (a.Succesvol !== false) return undefined;
  return a.Foutmelding ?? a.Melding ?? "the DD-API found no data";
}

export function waarnemingen(raw: unknown): RawWaarneming[] {
  return ((raw ?? {}) as RawAnswer).WaarnemingenLijst ?? [];
}

function newest(w: RawWaarneming): { m: RawMeting; ms: number } | undefined {
  let best: { m: RawMeting; ms: number } | undefined;
  for (const m of w.MetingenLijst ?? []) {
    const ms = Date.parse(m.Tijdstip ?? "");
    if (!Number.isNaN(ms) && (!best || ms > best.ms)) best = { m, ms };
  }
  return best;
}

function row(w: RawWaarneming, m: RawMeting, ms: number): NowRow {
  const meta = w.AquoMetadata ?? {};
  return {
    locatie: w.Locatie?.Code ?? "",
    naam: w.Locatie?.Naam ?? w.Locatie?.Code ?? "",
    grootheid: meta.Grootheid?.Code ?? "",
    procestype: meta.ProcesType ?? "",
    waarde: waarde(m),
    eenheid: meta.Eenheid?.Code ?? "",
    hoedanigheid: meta.Hoedanigheid?.Code ?? null,
    tijd: amsterdamIso(ms),
  };
}

export function latestRows(raw: unknown): NowRow[] {
  const series = waarnemingen(raw).flatMap((w) => {
    const n = newest(w);
    return n ? [{ w, ...n }] : [];
  });
  const newestPerLocation = new Map<string, number>();
  for (const s of series) {
    const code = s.w.Locatie?.Code ?? "";
    newestPerLocation.set(code, Math.max(newestPerLocation.get(code) ?? 0, s.ms));
  }
  return series.filter((s) => s.ms >= (newestPerLocation.get(s.w.Locatie?.Code ?? "") ?? 0) - STALE_MS).map((s) => row(s.w, s.m, s.ms));
}
