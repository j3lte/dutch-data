// boundRulings measures each view once (a view is up to 1 MB of text; stringifying it twice or more is waste).
import { describe, expect, test } from "bun:test";
import { fittingRows, jsonSize } from "../../../src/lib/output.ts";
import { boundRulings } from "../../../src/sources/rechtspraak/ruling-view.ts";

type View = Record<string, unknown>;

/** The previous implementation, as the reference for what is kept and cut. */
function boundReference(views: View[], maxBytes: number): void {
  const hint = "vraag minder ECLI's per aanroep, of gebruik part, match of chars";
  let room = maxBytes;
  for (const v of views) {
    const size = jsonSize(v);
    if (size <= room) {
      room -= size;
      continue;
    }
    if (typeof v.tekst === "string") {
      const tekst = v.tekst;
      const keep = Math.max(0, room - (size - jsonSize(tekst)) - 200);
      v.tekst = keep > 0 ? `${tekst.slice(0, keep)} …` : null;
      v.ingekort =
        keep > 0 ? `uitvoer max ~${maxBytes / 1000} KB: eerste ${keep} van ${tekst.length} tekens — ${hint}` : `tekst weggelaten (uitvoer max ~${maxBytes / 1000} KB) — ${hint}`;
    } else if (Array.isArray(v.fragmenten)) {
      const frags = v.fragmenten as unknown[];
      const others = size - jsonSize(frags);
      const keep = room > others ? fittingRows(frags, room - others - 200) : 0;
      if (keep < frags.length) {
        v.fragmenten = frags.slice(0, keep);
        v.ingekort = `uitvoer max ~${maxBytes / 1000} KB: ${keep} van ${frags.length} fragmenten — ${hint}`;
      }
    }
    room = Math.max(0, room - jsonSize(v));
  }
}

function sample(): View[] {
  return [
    { ecli: "a", tekens: 600, tekst: "x".repeat(600) },
    { ecli: "b", tekens: 900, tekst: `${"y".repeat(400)} …`, ingekort: "eerste 400 van 900 tekens — chars: 0 voor alles" },
    { ecli: "c", fragmenten: Array.from({ length: 8 }, (_, i) => `fragment ${i} ${"f".repeat(90)}`) },
    { ecli: "d", delen: ["beslissing"], tekst: "é–ü\"\\\n".repeat(200) },
    { ecli: "e", tekst: "z".repeat(5000) },
    { ecli: "f", fout: "niet gevonden" },
    { ecli: "g", fragmenten: ["één"] },
    { ecli: "h", tekst: "" },
  ];
}

describe("boundRulings measures", () => {
  test("each view once, whether it fits or is cut", () => {
    for (const max of [10_000, 1_500, 700, 100]) {
      const views = sample();
      const seen = new Map<View, number>();
      boundRulings(views, max, (v) => {
        seen.set(v as View, (seen.get(v as View) ?? 0) + 1);
        return jsonSize(v);
      });
      expect([...seen.values()].every((n) => n === 1)).toBe(true);
      expect(seen.size).toBe(views.length);
    }
  });
  test("and keeps and cuts exactly what it did before", () => {
    for (const max of [100_000, 10_000, 3_000, 1_500, 1_000, 700, 300, 100, 0]) {
      const a = sample();
      const b = sample();
      boundRulings(a, max);
      boundReference(b, max);
      expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    }
  });
});
