/** The saved Omgevingswet replies, cut to what the code reads. Public buildings only. */
import { readFileSync } from "node:fs";

export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../fixtures/dso/${name}.json`, import.meta.url), "utf8"));
}
