/** What of the register's free text, numbers and mailboxes may be a person's. Pure. When in doubt: withhold. */
import { words } from "../../lib/prefix-pick.ts";

/** 06 in any notation: "(06) 12 34 56 78", "+31 (0)6 …", "06 - …". Judged on the digits alone. */
export function isMobile(number: string): boolean {
  return /^(?:\+31|0031)?0?6/.test(number.replace(/[^\d+]/g, ""));
}

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
/** A run of digits with the signs a phone number is written with. */
const NUMBER = /(?<![\w+])(?:\(|\+)?\d(?:[\d\s().-]*\d)?/g;

function withoutMobile(run: string): string {
  const digits = run.replace(/\D/g, "").length;
  return digits >= 10 && isMobile(run) ? "[telefoon]" : run;
}

/** Free text of the register as it may be shown: no e-mail address, no mobile number. */
export function clean(text: string): string {
  return text.replace(EMAIL, "[e-mail]").replace(NUMBER, withoutMobile).replace(/\s+/g, " ").trim();
}

/** Words that name a desk or a department, never a person. A local part is a desk's only if every part of it is one. */
const DESK = new Set(
  ("administratie algemeen balie bestuur bestuurszaken burger burgerzaken bureau centrale college communicatie concern contact " +
    "directie email frontoffice gemeente gemeentebestuur gemeentehuis gemeentewinkel griffie helpdesk info informatie kantoor " +
    "kcc klant klantcontact klantcontactcentrum klantenservice loket mail post postbus postkamer provincie provinciehuis " +
    "publiek publieksvoorlichting publiekszaken raad raadsgriffie receptie secretariaat service servicedesk staf voorlichting " +
    "vragen waterschap woo zaken").split(" "),
);
/** Words of a name that say nothing about whose mailbox it is. */
const STOP = new Set("de den der van het een en voor op aan bij in te ten ter".split(" "));

export interface Owner {
  naam: string;
  afkorting?: string;
}

/** The organisation's own name, abbreviation and website name. */
function own(owner: Owner, sites: readonly string[]): Set<string> {
  const names = words(owner.naam).split(" ").filter((w) => w.length >= 3 && !STOP.has(w));
  const hosts = sites.flatMap((url) => URL.parse(url)?.hostname.replace(/^www\./, "").split(".").slice(0, -1) ?? []);
  return new Set([...names, names.join(""), words(owner.naam).replaceAll(" ", ""), words(owner.afkorting ?? "").replaceAll(" ", ""), ...hosts]);
}

export function isDeskMailbox(email: string, owner: Owner, sites: readonly string[]): boolean {
  const local = (email.split("@")[0] ?? "").toLowerCase();
  const mine = own(owner, sites);
  const parts = local.split(/[._+-]/).map((p) => p.replace(/\d+$/, "")).filter((p) => p !== "");
  return parts.length > 0 && (mine.has(local) || parts.every((p) => DESK.has(p) || mine.has(p)));
}
