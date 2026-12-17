/** Debat Direct links per stenogram speech (src/sources/tk/transcript-video.ts). */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { speechVideo } from "../../../src/sources/tk/transcript-video.ts";
import type { Speech } from "../../../src/sources/tk/xml.ts";
import { cleanupTempDirs, json, mockFetch, restoreFetch, useTempConfig } from "../../helpers.ts";

beforeEach(() => {
  useTempConfig();
});
afterEach(() => restoreFetch());
afterAll(() => cleanupTempDirs());

const PLEN = {
  id: "75f27696-0000-4000-8000-000000000001",
  name: "Energieraad",
  slug: "energieraad-10-00",
  debateDate: "2026-12-09",
  startedAt: "2026-12-09T10:00:00+0100",
  endedAt: "2026-12-09T18:00:00+0100",
  locationId: "plenaire-zaal",
  locationName: "Plenaire zaal",
  categoryIds: ["economische-zaken"],
};

function speech(begin: string | null, eind: string | null): Speech {
  return { spreker: "X", fractie: null, functie: null, voorzitter: false, tijd: begin?.slice(11, 16) ?? null, tekst: "", begin, eind };
}

describe("speechVideo", () => {
  test("a time that is not a time gives no link, or no end, instead of a URL without offset", async () => {
    mockFetch((url) => {
      if (url.pathname === "/api/agenda/2026-12-09") return json({ debates: [PLEN] });
      if (url.pathname === `/api/debates/${PLEN.id}`) return json({ ...PLEN, video: { catchup: { vodUrl: "https://vod.example/p/index.m3u8?hd=1" } } });
      return undefined;
    });
    const v = await speechVideo({ zaal: "Plenaire zaal", datum: "2026-12-09" }, [
      speech("2026-12-09T10:16:12", "2026-12-09T10:20:00"),
      speech("2026-12-09T10:16:12", "2026-12-09T25:00:00"),
      speech("2026-12-09T24:61:00", "2026-12-09T10:20:00"),
    ]);
    expect(v.links[0]?.hls).toContain("&end=2026-12-09T10%3A20%3A00%2B0100");
    expect(v.links[1]?.hls).not.toContain("&end=");
    expect(v.links[1]?.tot).toBeNull();
    expect(v.links[2]).toEqual({ van: null, tot: null, pagina: null, hls: null });
  });
});
