// Ids verified against the BWB SRU on 2026-12-18 (`dcterms.identifier=<id> and overheidbwb.geldigheidsdatum=<today>`
// returned the expected title). `ow` is left out on purpose: it is ambiguous (Omgevingswet, Onteigeningswet, ...).
const BW_BOEKEN: readonly (readonly [string, string])[] = [
  ["1", "BWBR0002656"],
  ["2", "BWBR0003045"],
  ["3", "BWBR0005291"],
  ["4", "BWBR0002761"],
  ["5", "BWBR0005288"],
  ["6", "BWBR0005289"],
  ["7", "BWBR0005290"],
  ["8", "BWBR0005034"],
];

const OTHER: readonly (readonly [string, string])[] = [
  ["sr", "BWBR0001854"],
  ["sv", "BWBR0001903"],
  ["rv", "BWBR0001827"],
  ["awb", "BWBR0005537"],
  ["gemw", "BWBR0005416"],
];

function buildAliases(): ReadonlyMap<string, string> {
  const map = new Map<string, string>(OTHER);
  for (const [boek, id] of BW_BOEKEN) {
    map.set(`bw${boek}`, id);
    map.set(`bw boek ${boek}`, id);
  }
  return map;
}

export const ALIASES: ReadonlyMap<string, string> = buildAliases();

export function aliasFor(name: string): string | undefined {
  return ALIASES.get(name.trim().toLowerCase().replace(/\s+/g, " "));
}

const BOEK_OF: ReadonlyMap<string, string> = new Map(BW_BOEKEN.map(([boek, id]) => [id, boek]));

/** The BW boek number of a BW boek's BWB id ("6" for BWBR0005289), else undefined. */
export function bwBoekOf(bwbId: string): string | undefined {
  return BOEK_OF.get(bwbId);
}
