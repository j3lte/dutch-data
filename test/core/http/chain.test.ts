import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { Effect } from "effect";
import { completingChain, HostResolver } from "../../../src/core/http/public-url.ts";
import { Upstream, type RequestSpec } from "../../../src/core/http/upstream.ts";
import { request } from "../../../src/sources/kiesraad/client.ts";
import { runTest, text, world, type Route } from "../../support/effect.ts";

const PEM = "-----BEGIN CERTIFICATE-----\nextra\n-----END CERTIFICATE-----\n";
const SPEC = { source: "kiesraad", url: "https://a.example/x", intermediates: [PEM] } satisfies RequestSpec;

/** The `tls` option of every request `spec` leads to. */
async function sent(spec: RequestSpec, route: Route = () => text("ok")): Promise<({ ca?: string[] } | undefined)[]> {
  await runTest(Effect.flatMap(Upstream, (up) => up.text(spec)), { route });
  return world().calls.map((c) => c.tls as { ca?: string[] } | undefined);
}

describe("RequestSpec.intermediates", () => {
  test("without it no tls option is set", async () => {
    expect(await sent({ source: "kiesraad", url: "https://a.example/x" })).toEqual([undefined]);
  });

  test("with it: the roots are kept, the intermediate is added, verification is not touched", async () => {
    const [tls] = await sent(SPEC);
    expect(tls?.ca).toContain(PEM);
    expect(tls?.ca?.length).toBeGreaterThanOrEqual(rootCertificates.length + 1);
    expect(Object.keys(tls ?? {})).toEqual(["ca"]);
    expect(JSON.stringify(await Effect.runPromise(completingChain([PEM])))).not.toContain("rejectUnauthorized");
  });

  test("a redirect to another host drops it, one on the same host keeps it", async () => {
    const hops: Record<string, string> = { "https://a.example/x": "https://a.example/y", "https://a.example/y": "https://b.example/z" };
    const calls = await sent(SPEC, (u) => {
      const next = hops[u.toString()];
      return next ? new Response(null, { status: 302, headers: { location: next } }) : text("ok");
    });
    expect(calls.map((t) => t !== undefined)).toEqual([true, true, false]);
  });

  test("with publicOnly the pinning's own tls option wins", async () => {
    const resolver: HostResolver = async () => [{ address: "93.184.215.14", family: 4 }];
    const spec = { ...SPEC, publicOnly: true };
    await runTest(Effect.flatMap(Upstream, (up) => up.text(spec)).pipe(Effect.provideService(HostResolver, resolver)), { route: () => text("ok") });
    const [call] = world().calls;
    expect(call?.url).toBe("https://93.184.215.14/x");
    expect(Object.keys(call?.tls as object).sort()).toEqual(["checkServerIdentity", "serverName"]);
  });

  test("only www.verkiezingsuitslagen.nl gets the Kiesraad's intermediate", () => {
    expect(request("https://www.verkiezingsuitslagen.nl/x").intermediates).toHaveLength(1);
    for (const url of ["https://data.overheid.nl/x", "https://www.verkiezingsuitslagen.nl.evil.example/x", "https://verkiezingsuitslagen.nl/x"]) {
      expect(request(url).intermediates).toBeUndefined();
    }
  });
});

describe("a certificate that does not verify", () => {
  const down: Route = () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("unable to verify the first certificate"), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" }) });
  };
  const message = (spec: RequestSpec) =>
    runTest(Effect.flip(Effect.flatMap(Upstream, (up) => up.text({ ...spec, retries: 0 }))), { route: down }).then((e) => e.message);

  test("is named, and with intermediates says the site's chain changed", async () => {
    expect(await message(SPEC)).toContain("TLS certificate check failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE");
    expect(await message(SPEC)).toContain("certificate chain changed");
    expect(await message({ source: "kiesraad", url: "https://a.example/x" })).not.toContain("changed");
  });
});

const OPENSSL = spawnSync("openssl", ["version"]).status === 0;
// the probe is TypeScript: a Node without type stripping cannot run it
const NODE = spawnSync("node", ["-e", "process.exit(process.features.typescript ? 0 : 1)"]).status === 0;
// in CI a missing or too old Node is a failure, not a skip
const PROBE_NODE = NODE || Boolean(process.env.CI);

/** A throwaway root, an intermediate and a leaf for localhost; the server will send the leaf only. */
function makeChain(dir: string): void {
  function openssl(...args: string[]): void {
    const r = spawnSync("openssl", args, { cwd: dir });
    if (r.status !== 0) throw new Error(`openssl ${args.join(" ")}: ${String(r.stderr)}`);
  }
  writeFileSync(join(dir, "ca.ext"), "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n");
  writeFileSync(join(dir, "leaf.ext"), "basicConstraints=CA:FALSE\nsubjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\n");
  // EC keys: made in milliseconds, where RSA ones can outlast a hook's time limit
  for (const name of ["root", "mid", "leaf"]) {
    openssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", `${name}.key`);
    openssl("req", "-new", "-key", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=test ${name}`);
  }
  openssl("x509", "-req", "-in", "root.csr", "-signkey", "root.key", "-extfile", "ca.ext", "-days", "2", "-out", "root.pem");
  openssl("x509", "-req", "-in", "mid.csr", "-CA", "root.pem", "-CAkey", "root.key", "-CAcreateserial", "-extfile", "ca.ext", "-days", "2", "-out", "mid.pem");
  openssl("x509", "-req", "-in", "leaf.csr", "-CA", "mid.pem", "-CAkey", "mid.key", "-CAcreateserial", "-extfile", "leaf.ext", "-days", "2", "-out", "leaf.pem");
}

// in CI a missing openssl is a failure, not a skip
describe.skipIf(!OPENSSL && !process.env.CI)("a server that leaves its intermediate out", () => {
  let dir = "";
  let server: Server;
  let url = "";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "dutch-data-tls-"));
    makeChain(dir);
    server = createServer({ key: readFileSync(join(dir, "leaf.key")), cert: readFileSync(join(dir, "leaf.pem")) }, (_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, resolve));
    url = `https://localhost:${(server.address() as AddressInfo).port}/`;
  }, 60_000);

  afterAll(() => {
    server?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function probe(runtime: string, trustRoot: boolean, completed: boolean): Promise<string> {
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", ...(trustRoot ? { NODE_EXTRA_CA_CERTS: join(dir, "root.pem") } : {}) };
    const child = spawn(runtime, [join(import.meta.dir, "chain-probe.ts"), url, ...(completed ? [join(dir, "mid.pem")] : [])], { env });
    let out = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (out += String(d)));
    return new Promise((resolve) => child.on("close", () => resolve(out.trim())));
  }

  const runtimes = [process.execPath, ...(PROBE_NODE ? ["node"] : [])];

  test.each(runtimes)(
    "%s: fails without the option, works with it, and still needs a trusted root",
    async (runtime) => {
      const [without, completed, untrusted] = await Promise.all([probe(runtime, true, false), probe(runtime, true, true), probe(runtime, false, true)]);
      expect(without).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE");
      expect(completed).toBe("200");
      expect(untrusted).toMatch(/SELF_SIGNED|UNABLE_TO_|CERT/);
    },
    60_000,
  );
});
