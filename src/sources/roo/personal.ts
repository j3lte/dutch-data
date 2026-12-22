/** What of the register's free text, numbers and mailboxes may be a person's. Pure. When in doubt: withhold. */
import { words } from "../../lib/prefix-pick.ts";

/** What may stand between the digits of a number: space, dot, any dash, slash or bracket. */
const GAP = String.raw`[\s.()\[\]/\p{Pd}]*`;
/** A mobile number wherever it stands: +31, 0031 or 31 with or without (0), or 0; then a 6 and eight digits. */
const MOBILE_SOURCE = String.raw`(?<![\d+])(?:\(?(?:\+|00)?31${GAP}(?:\(0\)|0)?|\(?0)${GAP}6(?:${GAP}\d){8}(?!\d)`;
const MOBILE = new RegExp(MOBILE_SOURCE, "gu");
const HAS_MOBILE = new RegExp(MOBILE_SOURCE, "u");

/** For a phone field, which also withholds a number that only starts like a mobile one. */
export function isMobile(number: string): boolean {
  return /^(?:\+31|0031)?0?6/.test(number.replace(/[^\d+]/g, "")) || HAS_MOBILE.test(number);
}

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

/** Free text of the register as it may be shown: no e-mail address, no mobile number. */
export function clean(text: string): string {
  return text.replace(EMAIL, "[e-mail]").replace(MOBILE, "[telefoon]").replace(/\s+/g, " ").trim();
}

/** Words that name a desk or a department, never a person. A local part is a desk's only if every part of it is one. */
const DESK = new Set(
  ("administratie algemeen balie bestuur bestuurszaken burger burgerzaken bureau centrale college communicatie concern contact " +
    "directie email frontoffice gemeente gemeentebestuur gemeentehuis gemeentewinkel griffie helpdesk info informatie kantoor " +
    "kcc klant klantcontact klantcontactcentrum klantenservice loket mail post postbus postkamer provincie provinciehuis " +
    "publiek publieksvoorlichting publiekszaken raad raadsgriffie receptie secretariaat service servicedesk staf voorlichting " +
    "vragen waterschap woo zaken vergunning vergunningen belasting belastingen stadhuis stadskantoor provinciale staten " +
    "bestuursondersteuning ondersteuning juridisch juridische financien personeel facilitair bezwaar klachten melding meldingen " +
    "vraag publiekscentrum infopunt informatiepunt informatiecentrum redactie webredactie webmaster website pers woordvoering " +
    "wooverzoek verzoek privacy archief bibliotheek inspectie handhaving toezicht registratie office").split(" "),
);
/** A compound that ends in one of these is a desk's too: "wethouderssecretariaat", "overijsselloket". */
const DESK_END = /(?:secretariaat|loket|zaken|griffie|bureau|contactcentrum|balie)$/;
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
  return parts.length > 0 && (mine.has(local) || parts.every((p) => DESK.has(p) || DESK_END.test(p) || mine.has(p)));
}
