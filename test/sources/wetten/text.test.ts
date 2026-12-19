import { describe, expect, test } from "bun:test";
import { beginOf } from "../../../src/sources/wetten/text.ts";
import type { Artikel } from "../../../src/sources/wetten/toestand.ts";

function artikel(i: number): Artikel {
  return { nr: String(i), label: `Artikel ${i}`, pad: "", inBijlage: false, status: "geldend", leden: [], tekst: `tekst ${i} ${"x".repeat(100)}` };
}

describe("beginOf", () => {
  const many = Array.from({ length: 1500 }, (_, i) => artikel(i + 1));

  test("stops accumulating at the cap: never more than cap plus one artikel, and cut like the full join", () => {
    let joined = 0;
    const counted = new Proxy(many, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) joined++;
        return Reflect.get(target, prop, receiver);
      },
    });
    const out = beginOf(counted, 500);
    expect(out.truncated).toBe(true);
    expect(out.text).toBe(many.map((a) => `${a.label}\n${a.tekst}`).join("\n\n").slice(0, 500));
    // 500 chars of ~125-char artikelen: a handful read, not 1 500
    expect(joined).toBeLessThan(10);
  });

  test("a law that fits the cap is returned whole, not truncated", () => {
    const few = many.slice(0, 2);
    const full = few.map((a) => `${a.label}\n${a.tekst}`).join("\n\n");
    expect(beginOf(few, full.length)).toEqual({ text: full, truncated: false });
    expect(beginOf([], 10)).toEqual({ text: "", truncated: false });
  });
});
