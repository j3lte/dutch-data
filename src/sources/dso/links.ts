/** A link that an API gives is shown only when a user can follow it, without a key, on an official host. */

const OFFICIAL = ["overheid.nl", "ruimtelijkeplannen.nl", "officielebekendmakingen.nl"];
/** The two API hosts answer only with a key. */
const API_HOSTS = new Set(["service.omgevingswet.overheid.nl", "ruimte.omgevingswet.overheid.nl"]);

function official(host: string): boolean {
  return !API_HOSTS.has(host) && OFFICIAL.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** The link as it is, or "" when it is none to show. */
export function usableLink(value: unknown): string {
  if (typeof value !== "string" || !URL.canParse(value)) return "";
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && official(url.hostname) ? value : "";
}
