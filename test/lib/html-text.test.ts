import { describe, expect, test } from "bun:test";
import { htmlToText } from "../../src/lib/html-text.ts";

describe("htmlToText", () => {
  test("paragraphs in a div become lines; entities are decoded", () => {
    expect(htmlToText("<div><p>Wet &amp; regel</p><p>· Awb</p></div>")).toBe("Wet & regel\n· Awb");
  });
  test("list items get bullets or, in an ordered list, numbers; <br> is a line break", () => {
    expect(htmlToText("<div><ol><li>een</li><li class='x'>twee<br>drie</li></ol></div>")).toBe("1. een\n2. twee\ndrie");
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
  test("nested lists number on their own", () => {
    expect(htmlToText("<ol><li>a<ul><li>x</li></ul></li><li>b</li></ol><ul><li>c</li></ul>")).toBe("1. a\n- x\n\n2. b\n\n- c");
  });
  test("an ordered list can start at another number", () => {
    expect(htmlToText('<ol start="3"><li>c</li><li>d</li></ol>')).toBe("3. c\n4. d");
  });
  test("a comment that is never closed stays as text", () => {
    expect(htmlToText("a<!-- b --> c <!-- d")).toBe("a c <!-- d");
    expect(htmlToText(`x${"<!-- ".repeat(200_000)}`)).toStartWith("x");
  });
  test("a bare < is text, not a tag; comments go", () => {
    expect(htmlToText("<p>score <50 of leeftijd >18 telt</p>")).toBe("score <50 of leeftijd >18 telt");
    expect(htmlToText("a <b>vet</b> <!-- weg --> <a href='x'>link</a>")).toBe("a vet link");
  });
});
