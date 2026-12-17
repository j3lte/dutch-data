/**
 * Checks on the main bundle's module graph (Bun.build `metafile`), run by scripts/build.ts. @effect/platform-bun must
 * stay off the Node path: only src/runtime/bun.ts imports it, and that file is only loaded through the dynamic
 * import() in src/runtime/index.ts, so Node never evaluates it.
 */

/** The part of Bun.build's metafile these checks read. */
export interface BuildMeta {
  inputs: Record<string, { imports?: readonly { path: string; kind: string }[] }>;
}

const BUN_RUNTIME = "src/runtime/bun.ts";
const PLATFORM_BUN = "/@effect/platform-bun/";

function isBunRuntime(path: string): boolean {
  return `/${path}`.endsWith(`/${BUN_RUNTIME}`);
}

function isPlatformBun(path: string): boolean {
  return `/${path}`.includes(PLATFORM_BUN);
}

/** One message per import that would load @effect/platform-bun outside the Bun path. Empty: none. */
export function bunPlatformLeaks(meta: BuildMeta): string[] {
  const out: string[] = [];
  for (const [from, input] of Object.entries(meta.inputs)) {
    if (isPlatformBun(from)) continue;
    for (const i of input.imports ?? []) {
      if (isBunRuntime(i.path) && i.kind !== "dynamic-import") out.push(`${from} imports ${i.path} statically`);
      else if (isPlatformBun(i.path) && !isBunRuntime(from)) out.push(`${from} imports ${i.path} (only ${BUN_RUNTIME} may)`);
    }
  }
  return out;
}
