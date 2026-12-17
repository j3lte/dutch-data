/** Fixture loader for the rechtspraak tests (files under test/fixtures/rechtspraak/, partly captured live 2026-12-17). */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "..", "..", "fixtures", "rechtspraak");

export function fixture(name: string): string {
  return readFileSync(join(DIR, name), "utf8");
}

export function fixtureJson<T = unknown>(name: string): T {
  return JSON.parse(fixture(name)) as T;
}
