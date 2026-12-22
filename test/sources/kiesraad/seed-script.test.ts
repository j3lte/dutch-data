import { expect, test } from "bun:test";
import { get } from "../../../scripts/kiesraad-elections.ts";
import { INTERMEDIATES } from "../../../src/sources/kiesraad/ca.ts";

test("the seed script completes the site's certificate chain", async () => {
  const real = globalThis.fetch;
  let init: { tls?: { ca?: string[] } } | undefined;
  globalThis.fetch = (async (_url: string, i: typeof init) => {
    init = i;
    return new Response("ok");
  }) as unknown as typeof fetch;
  try {
    expect(await get("/x")).toBe("ok");
  } finally {
    globalThis.fetch = real;
  }
  expect(init?.tls?.ca).toContain(INTERMEDIATES[0] as string);
  expect(init?.tls).not.toHaveProperty("rejectUnauthorized");
});
