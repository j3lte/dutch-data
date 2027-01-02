/**
 * The fake CBS as a route that pages v4 Observations as CBS does: it honours `Prefer: odata.maxpagesize` and gives a
 * `@odata.nextLink`. Without `$orderby=Id` the rows come measure by measure, so that the values of one combination are
 * apart, and a test that reads them that way fails. v3 tables page by their own `capAt` (see fake.ts).
 */
import { fakeCbs, type FakeTable } from "../fixtures/cbs/fake.ts";
import { json, type Route } from "./effect.ts";

const MAXPAGESIZE = /odata\.maxpagesize=(\d+)/;
const DEFAULT_PAGE = 100_000;

export interface PagedOptions {
  /** Leave out the observations without a value, as CBS does for most combinations it has nothing about. */
  sparse?: boolean;
  /** Rows of a page, whatever the request prefers (a server may choose a smaller page than asked). */
  pageSize?: number;
}

type Rows = Record<string, unknown>[];

export function pagedCbs(tables: FakeTable[], o: PagedOptions = {}): Route {
  const fake = fakeCbs(tables);
  // a table is generated once per URL, not once per page
  const kept = new Map<string, Rows>();
  async function rowsOf(url: URL): Promise<Rows | Response> {
    const key = url.toString();
    const known = kept.get(key);
    if (known) return known;
    // the fake cuts at its own page size: paging is done here
    const all = new URL(url);
    if (!all.searchParams.has("$top")) all.searchParams.set("$top", String(Number.MAX_SAFE_INTEGER));
    const answer = fake(all) as Response;
    if (answer.status !== 200) return answer;
    let rows = ((await answer.json()) as { value: Rows }).value;
    if (o.sparse) rows = rows.filter((r) => r.Value != null || r.StringValue != null);
    if (url.searchParams.get("$orderby") !== "Id") rows = rows.toSorted((a, b) => String(a.Measure).localeCompare(String(b.Measure)));
    kept.set(key, rows);
    return rows;
  }
  return async (url, call) => {
    if (!url.pathname.endsWith("/Observations")) return fake(url);
    const whole = new URL(url);
    whole.searchParams.delete("$skip");
    const rows = await rowsOf(whole);
    if (rows instanceof Response) return rows;
    const size = o.pageSize ?? Number(MAXPAGESIZE.exec(call.headers.prefer ?? "")?.[1] ?? DEFAULT_PAGE);
    const skip = Number(url.searchParams.get("$skip") ?? 0);
    const next = new URL(whole);
    next.searchParams.set("$skip", String(skip + size));
    return json({ value: rows.slice(skip, skip + size), ...(skip + size < rows.length ? { "@odata.nextLink": next.toString() } : {}) });
  };
}
