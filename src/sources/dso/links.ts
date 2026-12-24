/** A link that an API gives is shown only when a user can follow it, without a key, on an official host. */

const OFFICIAL = ["overheid.nl", "ruimtelijkeplannen.nl", "officielebekendmakingen.nl"];
/** The two API hosts answer only with a key. */
const API_HOSTS = new Set(["service.omgevingswet.overheid.nl", "ruimte.omgevingswet.overheid.nl"]);

function official(host: string): boolean {
  return !API_HOSTS.has(host) && OFFICIAL.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** Read differently by different parsers, or able to carry lines of their own. */
const AMBIGUOUS = /[\p{Cc}\\]/u;

/** The link as it was checked, or "" when it is none to show. */
export function usableLink(value: unknown): string {
  if (typeof value !== "string" || AMBIGUOUS.test(value) || !URL.canParse(value)) return "";
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && !url.port && official(url.hostname) ? url.href : "";
}
