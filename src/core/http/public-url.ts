/**
 * SSRF guard for tools that fetch caller-supplied URLs: http(s) only, no credentials, no private/loopback/link-local
 * targets (IPv4, IPv6 and the IPv6 forms that embed an IPv4 address), DNS-resolved. `Upstream` runs checkPublicUrl
 * on every redirect hop of a `publicOnly` request, inside the attempt's timeout. Every refusal is
 * `UpstreamError { reason: "refused" }`: never retried, never counted, never a reason for a stale fallback.
 *
 * The CIDR helpers are copied from src/net/public-url.ts (deleted at the cutover).
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Effect } from "effect";
import { UpstreamError } from "../errors.ts";
const BLOCKED_HOST = /(^|\.)(localhost|local|internal|home\.arpa)$/i;
const HEXTET = /^[0-9a-f]{1,4}$/;
const CIDR = /^([^/]+)\/(\d{1,3})$/;

/**
 * A CIDR prefix as 16-bit words (2 for IPv4, 8 for IPv6) with the bits past the prefix cleared. IPv4 shares the
 * matcher with IPv6 that way.
 */
export interface Cidr {
  words: readonly number[];
  bits: number;
}

/** "a.b.c.d" as two 16-bit words. Only for strings isIP() accepts as IPv4. */
function ipv4Words(ip: string): number[] {
  const [a = 0, b = 0, c = 0, d = 0] = ip.split(".").map(Number);
  return [(a << 8) | b, (c << 8) | d];
}

/** The mask of word `i` for a prefix of `bits` bits. */
function wordMask(bits: number, i: number): number {
  const inWord = Math.min(16, Math.max(0, bits - 16 * i));
  return (0xffff << (16 - inWord)) & 0xffff;
}

/** Parse "10.0.0.0/8" or "2001:db8::/32". Throws on a malformed prefix (the tables below are constants). */
export function parseCidr(cidr: string): Cidr {
  const m = CIDR.exec(cidr);
  const addr = m?.[1] ?? "";
  const words = isIP(addr) === 4 ? ipv4Words(addr) : ipv6Hextets(addr);
  const bits = Number(m?.[2]);
  if (!words || !(bits <= 16 * words.length)) throw new Error(`bad CIDR ${cidr}`);
  return { words: words.map((w, i) => w & wordMask(bits, i)), bits };
}

/** True when the address (as 16-bit words, same family as the prefix) lies inside `cidr`. */
export function inCidr(words: readonly number[], cidr: Cidr): boolean {
  for (let i = 0; i * 16 < cidr.bits; i++) if (((words[i] ?? 0) & wordMask(cidr.bits, i)) !== cidr.words[i]) return false;
  return true;
}

/** IPv4 ranges that are not public. */
const IPV4_BLOCKED: readonly Cidr[] = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "127.0.0.0/8",
  "224.0.0.0/3", // multicast 224/4, reserved 240/4, broadcast
  "100.64.0.0/10", // CGNAT
  "169.254.0.0/16", // link-local, cloud metadata
  "172.16.0.0/12",
  "192.168.0.0/16",
  "192.0.0.0/24", // IETF protocol assignments
  "192.0.2.0/24", // TEST-NET-1
  "192.88.99.0/24", // 6to4 relay anycast
  "198.18.0.0/15", // benchmarking
  "198.51.100.0/24", // TEST-NET-2
  "203.0.113.0/24", // TEST-NET-3
].map(parseCidr);

interface Ipv6Rule {
  cidr: Cidr;
  /** "ipv4": the IPv4 address embedded at hextet `ipv4At` decides (fetch reaches that address). */
  verdict: "blocked" | "public" | "ipv4";
  ipv4At?: number;
}

function rule(cidr: string, verdict: Ipv6Rule["verdict"], ipv4At?: number): Ipv6Rule {
  return { cidr: parseCidr(cidr), verdict, ipv4At };
}

/**
 * First match wins; no match is not public. Everything outside global unicast 2000::/3 falls through to that
 * default: unique-local fc00::/7, link-local fe80::/10, site-local fec0::/10, multicast ff00::/8, discard 100::/64,
 * the rest of ::/80 and of 64:ff9b::/32, reserved.
 */
const IPV6_RULES: readonly Ipv6Rule[] = [
  // IPv4-compatible ::/96, including :: and ::1, whose embedded 0.0.0.x is private
  rule("::/96", "ipv4", 6),
  rule("::ffff:0:0/96", "ipv4", 6), // IPv4-mapped
  rule("64:ff9b::/96", "ipv4", 6), // well-known NAT64 translates to the embedded IPv4 address
  // local-use NAT64 64:ff9b:1::/48 (and the rest of 64:ff9b::/32) is blocked by the default: where the IPv4 sits
  // depends on the operator's prefix length, so no single embedded address can be checked; nothing public lives there
  rule("2002::/16", "ipv4", 1), // 6to4 carries the IPv4 in hextets 1-2
  rule("2001::/23", "blocked"), // IETF protocol assignments: Teredo 2001::/32, benchmarking, ORCHID
  rule("2001:db8::/32", "blocked"), // documentation
  rule("3ff0::/12", "blocked"), // documentation 3fff::/20 (the whole 3ff0::/12 around it is unallocated)
  rule("2000::/3", "public"),
];

function ipv4Blocked(words: readonly number[]): boolean {
  return IPV4_BLOCKED.some((c) => inCidr(words, c));
}

/** True unless the address is ordinary global unicast (2000::/3 minus special ranges, or a public embedded IPv4). */
function ipv6Blocked(h: readonly number[]): boolean {
  // a handful of constant rules
  for (const r of IPV6_RULES) {
    if (!inCidr(h, r.cidr)) continue;
    if (r.verdict !== "ipv4") return r.verdict === "blocked";
    const at = r.ipv4At ?? 0;
    return ipv4Blocked(h.slice(at, at + 2));
  }
  return true;
}

/** "...:a.b.c.d" with the trailing dotted quad as two hextets, or undefined when the quad is not IPv4. */
function dottedTail(s: string, lastColon: number): string | undefined {
  const tail = s.slice(lastColon + 1);
  if (!tail.includes(".")) return s;
  if (isIP(tail) !== 4) return undefined;
  const [hi = 0, lo = 0] = ipv4Words(tail);
  return `${s.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
}

/** The hextet strings of an address without zone id or dotted quad, `::` expanded; undefined when malformed. */
function expandGroups(s: string): string[] | undefined {
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const rest = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  return missing < 1 ? undefined : [...head, ...new Array<string>(missing).fill("0"), ...rest];
}

/**
 * An IPv6 address as 8 hextets, or undefined when it doesn't parse. Handles `::` compression, a trailing dotted
 * quad (::ffff:1.2.3.4) and a zone id (fe80::1%eth0). Parsed numerically on purpose: WHATWG URL serialises
 * [::ffff:127.0.0.1] as [::ffff:7f00:1], which string patterns on the dotted form miss.
 */
export function ipv6Hextets(ip: string): number[] | undefined {
  let s = ip.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  const lastColon = s.lastIndexOf(":");
  if (lastColon < 0) return undefined;
  const plain = dottedTail(s, lastColon);
  const groups = plain === undefined ? undefined : expandGroups(plain);
  if (!groups) return undefined;
  const out: number[] = [];
  for (const g of groups) {
    if (!HEXTET.test(g)) return undefined;
    out.push(Number.parseInt(g, 16));
  }
  return out;
}

/** True when `ip` (an IPv4 or IPv6 literal) is not a public address. Unparseable addresses are refused. */
export function isNonPublicIp(ip: string): boolean {
  if (isIP(ip) === 4) return ipv4Blocked(ipv4Words(ip));
  const h = ipv6Hextets(ip);
  return h === undefined || ipv6Blocked(h);
}

/** The addresses `host` resolves to (none when it doesn't); settles at once when `signal` aborts (interruption). */
function resolveHost(host: string, signal: AbortSignal): Promise<string[]> {
  if (signal.aborted) return Promise.resolve([]);
  return new Promise((resolve) => {
    function onAbort(): void {
      resolve([]);
    }
    signal.addEventListener("abort", onAbort, { once: true });
    lookup(host, { all: true }).then(
      (addrs) => {
        signal.removeEventListener("abort", onAbort);
        resolve(addrs.map((x) => x.address));
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve([]);
      },
    );
  });
}

/** The URL and its bare host name, or why it is refused before any lookup. */
function parseTarget(url: string): { u: URL; host: string } | string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return `not a valid URL: ${url}`;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return `only http(s) URLs are allowed, got ${u.protocol}`;
  if (u.username || u.password) return "URLs with credentials are not allowed";
  const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return BLOCKED_HOST.test(host) ? `host ${host} is not public` : { u, host };
}

/**
 * `url` when it is http(s) on a public host (DNS-resolved), else `UpstreamError { reason: "refused" }`. The lookup
 * has no timeout of its own: the caller bounds it (Upstream runs it inside the attempt's budget); interruption
 * abandons it at once.
 */
export function checkPublicUrl(url: string, source: string): Effect.Effect<URL, UpstreamError> {
  return Effect.gen(function* () {
    const refuse = (message: string) => new UpstreamError({ source, status: 0, message, url, reason: "refused" });
    const target = parseTarget(url);
    if (typeof target === "string") return yield* refuse(target);
    const { u, host } = target;
    const addrs = isIP(host) ? [host] : yield* Effect.promise((signal) => resolveHost(host, signal));
    if (addrs.length === 0) return yield* refuse(`host ${host} does not resolve`);
    if (addrs.some(isNonPublicIp)) return yield* refuse(`host ${host} resolves to a non-public address`);
    return u;
  });
}
