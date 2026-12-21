/** bekendmakingen_text: metadata by id, then the XML manifestation as text. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { textWindow } from "../../lib/output.ts";
import { isPublicationHost } from "../shared/koop-sru.ts";
import { lookupDetail, readText } from "./client.ts";
import { isPersonRecord } from "./cql.ts";
import { BRON } from "./notes.ts";
import { toRow, type Detail } from "./records.ts";

type TextFn<A> = Effect.fn.Return<A, ToolInputError | UpstreamError | SourceUnavailable, Upstream | Cache>;
type Obj = Record<string, unknown>;

/** Publication ids of the seven bladen; Staatscourant also has ids like stcrt-2026-1234-n1. kst-/h-/ah- ids are tk's. */
export const ID_PATTERN = /^(gmb|prb|wsb|bgr|stcrt|stb|trb)-\d{4}-\d+(-[a-z0-9]+)?$/i;

function meta(d: Detail): Obj {
  return { ...toRow(d), ...(d.terInzage ? { terInzage: d.terInzage } : {}) };
}

export const readPublication = Effect.fn("bekendmakingen.read")(function* (id: string, max: number, offset: number | undefined): TextFn<Obj> {
  const d = yield* lookupDetail(id.toLowerCase());
  if (!d) return yield* inputError(`publication ${id} not found`, "Use an id from bekendmakingen_search (e.g. gmb-2026-594713).");
  if (isPersonRecord(d.types, d.titel)) return yield* inputError(`publication ${d.id} is about private persons and is not served`, `Open it at ${d.url}`);
  if (!d.xml) return { ...meta(d), itemUrl: d.itemUrl, melding: "No XML text for this publication: open the link (PDF or HTML).", tekst: null, bron: BRON };
  if (!isPublicationHost(d.xml)) return yield* inputError(`publication ${d.id} points to an unexpected location (${d.xml.slice(0, 120)})`, `Open it at ${d.url}`);
  const text = yield* readText(d.id, d.xml);
  return { ...meta(d), bron: BRON, ...textWindow(text, max, offset) };
});
