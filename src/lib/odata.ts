/**
 * Generic OData builders: string literals, filter clauses, query strings and the server's error message. Pure; the
 * GET and server-driven paging on `Upstream` live in src/core/http/odata.ts.
 */
const QUOTE = /'/g;

export type RawRow = Record<string, string | number | boolean | null | undefined>;

export interface ODataPage<T> {
  value: T[];
  "@odata.nextLink"?: string;
  "odata.nextLink"?: string;
  "@odata.count"?: number;
}

/** OData string literal. */
export function lit(s: string): string {
  return `'${s.replace(QUOTE, "''")}'`;
}

/** Join the truthy filter clauses with ` and ` (empty strings, false, 0, null and undefined are dropped). */
export function and(...xs: (string | false | undefined | null | 0)[]): string {
  const parts: string[] = [];
  for (const x of xs) if (x) parts.push(x);
  return parts.join(" and ");
}

/** OR-ed clauses, parenthesised when more than one. */
export function or(xs: readonly string[]): string {
  return xs.length === 1 ? (xs[0] as string) : `(${xs.join(" or ")})`;
}

/** Query string from params (`?a=b&c=d`); undefined and empty values are left out. */
export function qs(p: Record<string, string | number | undefined>): string {
  const parts: string[] = [];
  for (const k in p) {
    const v = p[k];
    if (v === undefined || v === "") continue;
    parts.push(`${k}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join("&")}` : "";
}

/** The server's message from an OData error body (v4 `error.message`, v3 `odata.error.message.value`), else the text. */
export function odataMessage(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: unknown }; "odata.error"?: { message?: { value?: unknown } } };
    const m = j.error?.message ?? j["odata.error"]?.message?.value;
    if (typeof m === "string" && m) return m;
  } catch {
    // plain text (some servers send every error that way) or an HTML page
  }
  const t = body.trim();
  return t.startsWith("<") ? "(HTML error page)" : t.replace(/\s+/g, " ").slice(0, 400);
}
