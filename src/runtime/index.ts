/**
 * The ONLY place that checks for Bun. Everything Bun-specific (bun:sqlite, Bun.serve) is loaded through dynamic
 * import() behind isBun(), so the Node path never touches it.
 */

export type RuntimeName = "bun" | "node";

interface BunGlobal {
  version: string;
}

function bunGlobal(): BunGlobal | undefined {
  return (globalThis as { Bun?: BunGlobal }).Bun;
}

export function isBun(): boolean {
  return bunGlobal() !== undefined;
}

export function runtimeName(): RuntimeName {
  return isBun() ? "bun" : "node";
}

export function runtimeVersion(): string {
  return bunGlobal()?.version ?? process.versions.node;
}
