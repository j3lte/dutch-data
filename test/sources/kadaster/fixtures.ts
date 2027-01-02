import { readFileSync } from "node:fs";

/** A recorded reply of the BAG API, cut to what the tests need (`_links` removed). */
export function fixture(name: string): any {
  return JSON.parse(readFileSync(new URL(`../../fixtures/kadaster/${name}.json`, import.meta.url), "utf8"));
}
