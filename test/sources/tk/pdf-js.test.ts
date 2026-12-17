// Offline: the built-in PDF reader (pdf.js through unpdf) and its time limit.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pdfTextJs, readPdf, type OpenPdf } from "../../../src/sources/tk/pdf-js.ts";

describe("pdfTextJs", () => {
  test("extracts the text of a real PDF", async () => {
    const bytes = new Uint8Array(readFileSync(join(import.meta.dirname, "../../fixtures/tk/motie.pdf")));
    expect(await pdfTextJs(bytes)).toContain("Motie van het lid Ten Hove");
  });

  test("an abort while the document is still parsing destroys the loading task", async () => {
    let destroyed = 0;
    // a file whose parsing never finishes: the loading task's promise never settles
    const open: OpenPdf = () => ({
      promise: new Promise(() => undefined),
      destroy: async () => {
        destroyed++;
      },
    });
    const ac = new AbortController();
    const reading = readPdf(open, new Uint8Array([37, 80, 68, 70]), ac.signal);
    setTimeout(() => ac.abort(), 10);
    await expect(reading).rejects.toThrow("aborted");
    expect(destroyed).toBeGreaterThan(0);
  });

  test("an already aborted signal opens nothing", async () => {
    let opened = 0;
    const open: OpenPdf = () => {
      opened++;
      return { promise: new Promise(() => undefined), destroy: async () => undefined };
    };
    const ac = new AbortController();
    ac.abort();
    await expect(readPdf(open, new Uint8Array([37]), ac.signal)).rejects.toThrow("aborted");
    expect(opened).toBe(0);
  });
});
