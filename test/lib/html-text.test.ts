import { describe, expect, test } from "bun:test";
import { htmlToText } from "../../src/lib/html-text.ts";

describe("htmlToText", () => {
  test("paragraphs in a div become lines; entities are decoded", () => {
    expect(htmlToText("<div><p>Wet &amp; regel</p><p>· Awb</p></div>")).toBe("Wet & regel\n· Awb");
  });
  test("list items get bullets, <br> a line break", () => {
    expect(htmlToText("<div><ol><li>een</li><li class='x'>twee<br>drie</li></ol></div>")).toBe("- een\n- twee\ndrie");
  });
  test("zero-width characters are removed and spacing collapsed", () => {
    expect(htmlToText("<p>a\u200b  b\n c</p>")).toBe("a b c");
  });
  test("plain text without tags stays as it is", () => {
    expect(htmlToText("Alleen tekst")).toBe("Alleen tekst");
  });
  test("&lt; and &gt; come out as characters", () => {
    expect(htmlToText("<p>x &lt; 5 &gt; 3</p>")).toBe("x < 5 > 3");
  });
});
