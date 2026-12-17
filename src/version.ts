import { readFileSync } from "node:fs";

/** Replaced with a string literal by scripts/build.ts (Bun.build `define`). Undefined when running from source. */
declare const __VERSION__: string | undefined;

function sourceVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0-dev";
  } catch {
    return "0.0.0-dev";
  }
}

export const VERSION: string = typeof __VERSION__ === "string" ? __VERSION__ : sourceVersion();

export const USER_AGENT = `dutch-data/${VERSION} (+https://github.com/j3lte/dutch-data)`;
