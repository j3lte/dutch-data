/** Entity ids look like `document:ibabs:gemeente:utrecht:<uuid>`: kind, supplier, organisation type, source key, local id. */
import { API } from "./notes.ts";

const ORG_TYPES = new Set(["gemeente", "provincie", "waterschap"]);

/** gemeente | provincie | waterschap from the id's third segment, null when it is something else. */
export function orgTypeOf(id: string): string | null {
  const t = id.split(":")[2];
  return t !== undefined && ORG_TYPES.has(t) ? t : null;
}

/** The stable link to OpenBesluitvorming's stored copy of a document (the bucket URL in `downloadUrl` is not stable). */
export function pdfLink(id: string): string {
  return `${API}/entities/${encodeURIComponent(id)}/pdf`;
}
