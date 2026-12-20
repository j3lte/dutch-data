/** Fractie variants (src/sources/tk/fracties.ts): the pure resolver, against entries shaped like the two name spaces. */
import { describe, expect, test } from "bun:test";
import { resolveFractie, type FractieEntry, type Resolution } from "../../../src/sources/tk/fracties.ts";

/** Fractie.Afkorting entries: name = afkorting, keys = afkorting and NaamNL (50PLUS has two Fractie rows). */
const AFKORTINGEN: FractieEntry[] = [
  { name: "GL", keys: ["GL", "GroenLinks"] },
  { name: "PvdA", keys: ["PvdA", "Partij van de Arbeid"] },
  { name: "GroenLinks-PvdA", keys: ["GroenLinks-PvdA", "GroenLinks-PvdA"] },
  { name: "PvdD", keys: ["PvdD", "Partij voor de Dieren"] },
  { name: "ChristenUnie", keys: ["ChristenUnie", "ChristenUnie"] },
  { name: "50PLUS", keys: ["50PLUS", "50PLUS"] },
  { name: "50PLUS", keys: ["50PLUS", "50PLUS"] },
  { name: "Nieuw Sociaal Contract", keys: ["Nieuw Sociaal Contract", "Nieuw Sociaal Contract"] },
  { name: "PVV", keys: ["PVV", "Partij voor de Vrijheid"] },
];

/** Stemming/ZaakActor.FractieNaam entries: the vote names, with the keys of the Fractie rows that carry that name. */
const STEMNAMEN: FractieEntry[] = [
  { name: "GroenLinks", keys: ["GroenLinks", "GL"] },
  { name: "GroenLinks-PvdA", keys: ["GroenLinks-PvdA"] },
  { name: "PvdD", keys: ["PvdD", "Partij voor de Dieren"] },
  { name: "ChristenUnie", keys: ["ChristenUnie"] },
  { name: "NSC", keys: ["NSC"] },
  { name: "50PLUS", keys: ["50PLUS"] },
  { name: "PVV", keys: ["PVV", "Partij voor de Vrijheid"] },
];

describe("resolveFractie: Fractie.Afkorting entries (tk_members)", () => {
  test.each<[string, Resolution]>([
    // the measured failures
    ["GL-PvdA", { kind: "resolved", name: "GroenLinks-PvdA" }],
    ["groenlinks pvda", { kind: "resolved", name: "GroenLinks-PvdA" }],
    ["Partij voor de Dieren", { kind: "resolved", name: "PvdD" }],
    ["cu", { kind: "resolved", name: "ChristenUnie" }],
    // folding: case, spaces, punctuation, diacritics
    ["christen unie", { kind: "resolved", name: "ChristenUnie" }],
    ["partij van de arbeid", { kind: "resolved", name: "PvdA" }],
    ["  Partij voor de Vrijheid ", { kind: "resolved", name: "PVV" }],
    // two Fractie rows with the same afkorting are one name
    ["50 plus", { kind: "resolved", name: "50PLUS" }],
    // an input that is a name already (exactly, trimmed): nothing to resolve
    ["PVV", { kind: "same" }],
    [" PVV ", { kind: "same" }],
    ["50PLUS", { kind: "same" }],
    // a case-only difference is a variant: the rows compare exactly, so it is resolved to the name
    ["pvv", { kind: "resolved", name: "PVV" }],
    ["50plus", { kind: "resolved", name: "50PLUS" }],
    // nothing near, or only near
    ["Forum voor Democratie", { kind: "none", suggestions: [] }],
    ["Christenunie2", { kind: "none", suggestions: ["ChristenUnie"] }],
    ["PvdAA", { kind: "none", suggestions: ["PvdA", "PvdD"] }],
  ])("%j", (input, want) => {
    expect(resolveFractie(input, AFKORTINGEN)).toEqual(want);
  });
});

describe("resolveFractie: vote-name entries (votes, motions, ranking)", () => {
  test.each<[string, Resolution]>([
    ["GL-PvdA", { kind: "resolved", name: "GroenLinks-PvdA" }],
    ["groenlinks pvda", { kind: "resolved", name: "GroenLinks-PvdA" }],
    ["Partij voor de Dieren", { kind: "resolved", name: "PvdD" }],
    ["cu", { kind: "resolved", name: "ChristenUnie" }],
    // the afkorting of a fractie whose votes carry another name
    ["GL", { kind: "resolved", name: "GroenLinks" }],
    ["PvdD", { kind: "same" }],
    ["GroenLinks", { kind: "same" }],
    ["groenlinks", { kind: "resolved", name: "GroenLinks" }],
    ["pvdd", { kind: "resolved", name: "PvdD" }],
    ["nsc", { kind: "resolved", name: "NSC" }],
  ])("%j", (input, want) => {
    expect(resolveFractie(input, STEMNAMEN)).toEqual(want);
  });

  test("an alias applies only when its target is among the entries", () => {
    expect(resolveFractie("cu", STEMNAMEN.filter((e) => e.name !== "ChristenUnie"))).toEqual({ kind: "none", suggestions: [] });
    expect(resolveFractie("GL-PvdA", [{ name: "PVV", keys: ["PVV"] }])).toEqual({ kind: "none", suggestions: [] });
  });
});

describe("resolveFractie: ambiguity, suggestions, cost", () => {
  test("several names behind one fold: all listed, none picked", () => {
    const entries: FractieEntry[] = [
      { name: "Lid Keijzer", keys: ["Lid Keijzer", "Keijzer"] },
      { name: "Keijzer", keys: ["Keijzer"] },
      { name: "Groep Keijzers", keys: ["Groep Keijzers"] },
    ];
    expect(resolveFractie("keijzer.", entries)).toEqual({ kind: "ambiguous", names: ["Lid Keijzer", "Keijzer"] });
  });

  test("suggestions are entry names, deduplicated, at most 3, nearest first", () => {
    const entries: FractieEntry[] = ["Volt", "Volt Nederland", "Voltt", "Vold", "Volz"].map((n) => ({ name: n, keys: [n, n.toLowerCase()] }));
    const r = resolveFractie("Voldt", entries);
    expect(r.kind).toBe("none");
    if (r.kind === "none") expect(r.suggestions).toEqual(["Vold", "Volt", "Voltt"]);
  });

  test("an input without letters or digits matches nothing", () => {
    expect(resolveFractie("--", AFKORTINGEN)).toEqual({ kind: "none", suggestions: [] });
  });

  test("no entries: nothing to resolve to", () => {
    expect(resolveFractie("PVV", [])).toEqual({ kind: "none", suggestions: [] });
  });

  test("10 000 entries are indexed once and resolved quickly", () => {
    const many: FractieEntry[] = Array.from({ length: 10_000 }, (_, i) => ({ name: `Fractie ${i}`, keys: [`Fractie ${i}`, `F${i}`] }));
    const started = performance.now();
    expect(resolveFractie("fractie-7777", many)).toEqual({ kind: "resolved", name: "Fractie 7777" });
    expect(performance.now() - started).toBeLessThan(500);
  });
});
