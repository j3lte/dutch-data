import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { UpstreamError } from "../../src/core/errors.ts";
import { checkedLookup, checkPublicUrl, inCidr, NOT_PUBLIC_CODE, type HostResolver, ipv6Hextets, isNonPublicIp, parseCidr } from "../../src/core/http/public-url.ts";

describe("parseCidr / inCidr", () => {
  test.each<[string, number[], number]>([
    ["10.0.0.0/8", [0x0a00, 0], 8],
    ["100.64.0.0/10", [0x6440, 0], 10],
    ["192.0.2.0/24", [0xc000, 0x0200], 24],
    ["10.1.2.3/8", [0x0a00, 0], 8], // host bits are cleared
    ["2001:db8::/32", [0x2001, 0xdb8, 0, 0, 0, 0, 0, 0], 32],
    ["::ffff:0:0/96", [0, 0, 0, 0, 0, 0xffff, 0, 0], 96],
    ["2000::/3", [0x2000, 0, 0, 0, 0, 0, 0, 0], 3],
  ])("parses %s", (cidr, words, bits) => {
    expect(parseCidr(cidr)).toEqual({ words, bits });
  });

  test.each(["10.0.0.0", "10.0.0.0/33", "::/129", "nope/8", "1.2.3/8", "10.0.0.0/x"])("refuses %s", (cidr) => {
    expect(() => parseCidr(cidr)).toThrow("bad CIDR");
  });

  test.each<[string, number[], boolean]>([
    ["100.64.0.0/10", [0x6440, 0], true],
    ["100.64.0.0/10", [0x647f, 0xffff], true],
    ["100.64.0.0/10", [0x643f, 0xffff], false],
    ["100.64.0.0/10", [0x6480, 0], false],
    ["2001::/23", [0x2001, 0x1ff, 0, 0, 0, 0, 0, 0], true],
    ["2001::/23", [0x2001, 0x200, 0, 0, 0, 0, 0, 0], false],
    ["::/96", [0, 0, 0, 0, 0, 0, 0x7f00, 1], true],
    ["::/96", [0, 0, 0, 0, 0, 1, 0x7f00, 1], false],
  ])("%s contains %j: %p", (cidr, words, inside) => {
    expect(inCidr(words, parseCidr(cidr))).toBe(inside);
  });
});

describe("ipv6Hextets", () => {
  test.each<[string, number[] | undefined]>([
    ["::", [0, 0, 0, 0, 0, 0, 0, 0]],
    ["::1", [0, 0, 0, 0, 0, 0, 0, 1]],
    ["1::", [1, 0, 0, 0, 0, 0, 0, 0]],
    ["2001:DB8::8:800:200C:417A", [0x2001, 0xdb8, 0, 0, 8, 0x800, 0x200c, 0x417a]],
    ["::ffff:127.0.0.1", [0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]],
    ["fe80::1%eth0", [0xfe80, 0, 0, 0, 0, 0, 0, 1]],
    ["1:2:3:4:5:6:7:8", [1, 2, 3, 4, 5, 6, 7, 8]],
    ["1:2:3:4:5:6:7", undefined],
    ["1:2:3:4:5:6:7:8:9", undefined],
    ["1::2::3", undefined],
    ["1:2:3:4::5:6:7:8", undefined], // :: must stand for at least one group
    ["::1.2.3.256", undefined],
    ["12345::1", undefined],
    ["1.2.3.4", undefined],
  ])("%s", (ip, expected) => {
    expect(ipv6Hextets(ip)).toEqual(expected);
  });
});

describe("isNonPublicIp", () => {
  // boundaries of every blocked range, both sides
  test.each<[string, boolean]>([
    ["0.255.255.255", true],
    ["1.0.0.0", false],
    ["9.255.255.255", false],
    ["11.0.0.0", false],
    ["100.63.255.255", false],
    ["100.64.0.0", true],
    ["100.127.255.255", true],
    ["100.128.0.0", false],
    ["169.253.255.255", false],
    ["172.15.255.255", false],
    ["172.16.0.0", true],
    ["172.31.255.255", true],
    ["172.32.0.0", false],
    ["192.0.1.1", false],
    ["192.0.0.8", true],
    ["192.88.98.1", false],
    ["192.88.99.1", true],
    ["198.17.255.255", false],
    ["198.19.255.255", true],
    ["198.20.0.0", false],
    ["223.255.255.255", false],
    ["224.0.0.0", true],
    ["255.255.255.255", true],
    ["::ffff:8.8.8.8", false],
    ["::ffff:192.168.1.1", true],
    ["::1", true],
    ["::", true],
    ["::1:0:0:1", true], // rest of ::/80
    ["64:ff9b::8.8.8.8", false],
    ["64:ff9b::10.0.0.1", true],
    ["64:ff9b:0:0:1::", true], // rest of 64:ff9b::/32
    ["2002:808:808::", false],
    ["2002:a00:1::", true],
    ["2001:1ff::1", true],
    ["2001:200::1", false],
    ["2001:db8::1", true],
    ["2001:db9::1", false],
    ["3fef::1", false],
    ["3ff0::1", true],
    ["1fff::1", true],
    ["4000::1", true],
    ["fc00::1", true],
    ["not an address", true],
  ])("%s: %p", (ip, blocked) => {
    expect(isNonPublicIp(ip)).toBe(blocked);
  });
});

describe("checkPublicUrl", () => {
  async function refusal(url: string): Promise<unknown> {
    const exit = await Effect.runPromiseExit(checkPublicUrl(url, "t"));
    if (Exit.isSuccess(exit)) throw new Error(`expected ${url} to be refused`);
    const reason = exit.cause.reasons.find((r) => r._tag === "Fail");
    return reason?._tag === "Fail" ? reason.error : undefined;
  }

  test.each([
    "http://127.0.0.1/x",
    "http://169.254.169.254/latest",
    "http://[::1]/",
    "http://[::]/",
    "http://10.1.2.3/",
    "http://0.0.0.0/",
    "http://192.0.2.1/",
    "http://198.51.100.7/",
    "http://203.0.113.9/",
    "file:///etc/passwd",
    "http://localhost:3000/",
    "http://localhost./",
    "http://user:pw@example.org/",
    // WHATWG URL serialises the mapped form as hex ([::ffff:7f00:1]); fetch still reaches loopback
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[::ffff:a9fe:a9fe]/",
    "http://[::ffff:10.0.0.1]/",
    "http://[::7f00:1]/",
    "http://[::ffff:0:7f00:1]/",
    "http://[64:ff9b::a9fe:a9fe]/",
    "http://[64:ff9b:1::a00:1]/",
    "http://[2002:7f00:1::]/",
    "http://[2002:a9fe:a9fe::1]/",
    "http://[fec0::1]/",
    "http://[fe80::1]/",
    "http://[fd12:3456::1]/",
    "http://[ff02::1]/",
    "http://[100::1]/",
    "http://[2001::1]/",
    "http://[2001:db8::1]/",
    "http://[3fff::1]/",
    "not a url",
  ])("refuses %s (reason refused, not counted)", async (url) => {
    const err = await refusal(url);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ source: "t", status: 0, reason: "refused" });
  });

  test("messages name the problem", async () => {
    expect(await refusal("http://127.0.0.1/")).toMatchObject({ message: "host 127.0.0.1 resolves to a non-public address" });
    expect(await refusal("http://localhost./")).toMatchObject({ message: "host localhost is not public" });
    expect(await refusal("ftp://example.org/")).toMatchObject({ message: "only http(s) URLs are allowed, got ftp:" });
    expect(await refusal("http://u:p@example.org/")).toMatchObject({ message: "URLs with credentials are not allowed" });
    expect(await refusal("nope")).toMatchObject({ message: "not a valid URL: nope" });
  });

  // literals only: no DNS in the offline suite
  test.each([
    "http://8.8.8.8/",
    "https://93.184.215.14/x",
    "http://[2a00:1450:4001:80b::200e]/",
    "http://[2606:4700:4700::1111]/",
    "http://[::ffff:8.8.8.8]/",
    "http://[64:ff9b::808:808]/",
    "http://[2002:808:808::1]/",
  ])("accepts %s", async (url) => {
    expect((await Effect.runPromise(checkPublicUrl(url, "t"))).url.href).toBe(new URL(url).href);
  });
});

describe("checkedLookup (the connect-time lookup of Node's fetch)", () => {
  function lookupOnce(lookup: ReturnType<typeof checkedLookup>, all: boolean): Promise<{ err: (Error & { code?: string }) | null; address?: unknown }> {
    return new Promise((resolve) => lookup("rebind.test", { all }, (err, address) => resolve({ err, address })));
  }

  test("checks what it resolves at connect time: public, then a rebind to loopback is refused", async () => {
    let n = 0;
    const resolver: HostResolver = async () => (n++ === 0 ? [{ address: "93.184.215.14", family: 4 }] : [{ address: "127.0.0.1", family: 4 }]);
    const lookup = checkedLookup(resolver);
    expect(await lookupOnce(lookup, true)).toEqual({ err: null, address: [{ address: "93.184.215.14", family: 4 }] });
    const second = await lookupOnce(lookup, false);
    expect(second.err?.code).toBe(NOT_PUBLIC_CODE);
    expect(second.address).toBeUndefined();
  });

  test("one non-public address among public ones refuses the host", async () => {
    const lookup = checkedLookup(async () => [
      { address: "93.184.215.14", family: 4 },
      { address: "fd00::1", family: 6 },
    ]);
    expect((await lookupOnce(lookup, true)).err?.code).toBe(NOT_PUBLIC_CODE);
  });

  test("single-address form", async () => {
    const lookup = checkedLookup(async () => [{ address: "93.184.215.14", family: 4 }]);
    const got = await new Promise<unknown[]>((resolve) => lookup("rebind.test", {}, (...args) => resolve(args)));
    expect(got).toEqual([null, "93.184.215.14", 4]);
  });
});

/** Why the node fixture can't run here (no `node` on PATH, or one older than 24 that can't import .ts), or undefined. */
function nodeProblem(): string | undefined {
  const node = Bun.which("node");
  if (!node) return "no node on PATH";
  const version = spawnSync(node, ["--version"], { encoding: "utf8" }).stdout.trim();
  const major = Number(/^v(\d+)/.exec(version)?.[1]);
  return major >= 24 ? undefined : `node ${version || "of unknown version"} on PATH, needs >= 24`;
}

const NODE_PROBLEM = nodeProblem();

/** The developer's shell may carry proxy settings (undici lets lowercase win): the fixture sets only its own. */
const PROXY_ENV = ["NODE_USE_ENV_PROXY", "http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "no_proxy", "NO_PROXY"];

function withoutProxyEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of PROXY_ENV) delete env[k];
  return env;
}
// bun test lists skipped tests by count only: say why
if (NODE_PROBLEM) console.warn(`public-url.test.ts: skipping the node pinning tests: ${NODE_PROBLEM}`);

describe.skipIf(NODE_PROBLEM !== undefined)(`pinning under node (undici dispatcher)${NODE_PROBLEM ? `: skipped, ${NODE_PROBLEM}` : ""}`, () => {
  const script = join(import.meta.dir, "..", "fixtures", "node", "pinning.mjs");

  function runFixture(env: Record<string, string>): unknown {
    const run = spawnSync("node", [script], { encoding: "utf8", timeout: 20_000, env: { ...withoutProxyEnv(), ...env } });
    expect(run.stderr).toBe("");
    return JSON.parse(run.stdout);
  }

  test("a connection to a host that resolves to loopback at connect time is refused, the server sees nothing", () => {
    expect(runFixture({})).toEqual({ tag: "dispatcher", agent: "Agent", refused: true, hits: 0, lookups: 1 });
  });

  test("NODE_USE_ENV_PROXY=1: a NO_PROXY host connects directly and is pinned the same way", () => {
    // the proxy (a closed port) is never used for rebind.test: NO_PROXY sends it direct
    const env = { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "rebind.test" };
    expect(runFixture(env)).toEqual({ tag: "dispatcher", agent: "EnvHttpProxyAgent", refused: true, hits: 0, lookups: 1 });
  });
});
