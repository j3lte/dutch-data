import { readFileSync } from "node:fs";

/** A fixture trimmed from live KNMI answers (2026-12-21). */
export function fixtureText(name: string): string {
  return readFileSync(new URL(`../../fixtures/knmi/${name}`, import.meta.url), "utf8");
}
