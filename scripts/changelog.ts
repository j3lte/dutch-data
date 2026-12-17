/**
 * Changelog lines as @changesets/changelog-github writes them, without thanking the maintainers for their own work:
 * "Thanks @j3lte!" on the maintainer's own release notes reads odd. Outside contributors are still thanked.
 *
 * .changeset/config.json: "changelog": ["../scripts/changelog.ts", { "repo": "j3lte/dutch-data", "maintainers": [...] }]
 * `changeset version` loads this with import() under Node (type stripping) or Bun: erasable TypeScript only, no Bun APIs.
 * Changesets takes the named getReleaseLine / getDependencyReleaseLine exports.
 */
import github from "@changesets/changelog-github";

type ReleaseLineArgs = Parameters<typeof github.getReleaseLine>;
type DependencyLineArgs = Parameters<typeof github.getDependencyReleaseLine>;

/** " Thanks [@a](url), [@b](url)!" as changelog-github writes the credit. */
const THANKS = / Thanks ((?:\[@[^\]]+\]\([^)]+\)(?:, )?)+)!/;
const USER = /^\[@([^\]]+)\]/;

/** The line without the maintainers in its thanks; without the thanks when no one is left. Logins match case-insensitively. */
export function withoutSelfThanks(line: string, maintainers: readonly string[]): string {
  if (!maintainers.length) return line;
  const skip = new Set(maintainers.map((u) => u.toLowerCase()));
  return line.replace(THANKS, (_all, list: string) => {
    const kept = list.split(", ").filter((link) => !skip.has(USER.exec(link)?.[1]?.toLowerCase() ?? ""));
    return kept.length ? ` Thanks ${kept.join(", ")}!` : "";
  });
}

function maintainersOf(options: unknown): string[] {
  const m = (options as { maintainers?: unknown } | null | undefined)?.maintainers;
  return Array.isArray(m) ? m.filter((x): x is string => typeof x === "string") : [];
}

export async function getReleaseLine(...args: ReleaseLineArgs): Promise<string> {
  return withoutSelfThanks(await github.getReleaseLine(...args), maintainersOf(args[2]));
}

export async function getDependencyReleaseLine(...args: DependencyLineArgs): Promise<string> {
  return await github.getDependencyReleaseLine(...args);
}
