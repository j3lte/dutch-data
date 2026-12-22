/**
 * SSRF guard for tools that fetch caller-supplied URLs: http(s) only, no credentials, no private/loopback/link-local
 * targets (IPv4, IPv6 and the IPv6 forms that embed an IPv4 address), DNS-resolved. `Upstream` runs checkPublicUrl
 * on every redirect hop of a `publicOnly` request, inside the attempt's timeout. Every refusal is
 * `UpstreamError { reason: "refused" }`: never retried, never counted, never a reason for a stale fallback.
 *
 * DNS rebinding: a check is worthless when the fetch resolves the host again and connects elsewhere. The connection
 * must go to an address that was checked (`pinning`):
 * - Node: fetch is undici; the request gets its own undici dispatcher (the class of Node's global one, no
 *   dependency) whose connect-time `lookup` is `checkedLookup`. The addresses checked are the ones connected to.
 *   With NODE_USE_ENV_PROXY=1 that class is `EnvHttpProxyAgent`: direct (NO_PROXY) connections are pinned the same
 *   way; a request sent through the proxy is resolved by the proxy, so only the check before it guards that one.
 * - Bun (no undici dispatcher): the host is resolved once by `checkPublicUrl` and the request goes to the checked
 *   address itself, with the original `Host` header and, for https, SNI and the certificate check bound to the host
 *   name (`tls.serverName`, `tls.checkServerIdentity`).
 * Residual risk (SECURITY.md): the Node path uses Node's internal undici `Agent` (not a public API). A runtime that
 * exposes that class but ignores fetch's `dispatcher` option would be guarded by the check alone, which a rebinding
 * DNS server can race. Without the class the address path is used: still pinned, but Node's fetch ignores both
 * `tls` and the `host` header, so https then fails (the certificate names the host, not the address) and http goes
 * out with `Host: <ip>`. Bun 1.2.x sends the request before it rejects a certificate for the wrong name: the headers
 * reach the checked public address, no SSRF impact. On the address path only the first usable
 * address is tried (IPv4 first), so a host whose first address is unreachable fails instead of trying the next.
 *
 * The CIDR helpers are copied from src/net/public-url.ts (deleted at the cutover).
 */
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import * as tls from "node:tls";
import type { PeerCertificate } from "node:tls";
import { Context, Effect } from "effect";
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

/** Resolves a host name to all its addresses. Replaced in tests to play a rebinding DNS server. */
export type HostResolver = (host: string) => Promise<readonly LookupAddress[]>;

function systemResolver(host: string): Promise<readonly LookupAddress[]> {
  return lookup(host, { all: true });
}

export const HostResolver = Context.Reference<HostResolver>("dutch-data/HostResolver", { defaultValue: () => systemResolver });

/** The addresses `host` resolves to (none when it doesn't); settles at once when `signal` aborts (interruption). */
function resolveHost(resolve: HostResolver, host: string, signal: AbortSignal): Promise<readonly LookupAddress[]> {
  if (signal.aborted) return Promise.resolve([]);
  return new Promise((done) => {
    function onAbort(): void {
      done([]);
    }
    signal.addEventListener("abort", onAbort, { once: true });
    resolve(host).then(
      (addrs) => {
        signal.removeEventListener("abort", onAbort);
        done(addrs);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        done([]);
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

/** A URL that passed the check, with the addresses that were checked (the literal itself for an IP host). */
export interface PublicTarget {
  url: URL;
  host: string;
  literal: boolean;
  addresses: readonly LookupAddress[];
}

/**
 * `url` when it is http(s) on a public host (DNS-resolved), else `UpstreamError { reason: "refused" }`. The lookup
 * has no timeout of its own: the caller bounds it (Upstream runs it inside the attempt's budget); interruption
 * abandons it at once.
 */
export const checkPublicUrl = Effect.fn("core.checkPublicUrl")(function* (url: string, source: string): Effect.fn.Return<PublicTarget, UpstreamError> {
  const refuse = (message: string) => new UpstreamError({ source, status: 0, message, url, reason: "refused" });
  const target = parseTarget(url);
  if (typeof target === "string") return yield* refuse(target);
  const { u, host } = target;
  const family = isIP(host);
  const resolve = yield* HostResolver;
  const addrs = family ? [{ address: host, family }] : yield* Effect.promise((signal) => resolveHost(resolve, host, signal));
  if (addrs.length === 0) return yield* refuse(`host ${host} does not resolve`);
  if (addrs.some((a) => isNonPublicIp(a.address))) return yield* refuse(`host ${host} resolves to a non-public address`);
  return { url: u, host, literal: family !== 0, addresses: addrs };
});

/** The `code` of the error `checkedLookup` refuses a connection with. */
export const NOT_PUBLIC_CODE = "ERR_DUTCH_DATA_NOT_PUBLIC";

function notPublic(host: string): Error {
  return Object.assign(new Error(`host ${host} resolves to a non-public address`), { code: NOT_PUBLIC_CODE });
}

type LookupCallback = (err: (Error & { code?: string }) | null, address?: string | LookupAddress[], family?: number) => void;

/** Addresses of the family asked for (0 or none = any). */
function ofFamily(addrs: readonly LookupAddress[], family: number | undefined): LookupAddress[] {
  return family === 4 || family === 6 ? addrs.filter((a) => a.family === family) : [...addrs];
}

function answer(host: string, addrs: readonly LookupAddress[], options: { all?: boolean; family?: number }, callback: LookupCallback): void {
  if (addrs.some((a) => isNonPublicIp(a.address))) return callback(notPublic(host));
  const usable = ofFamily(addrs, options.family);
  const first = usable[0];
  if (!first) return callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" }));
  if (options.all) callback(null, usable);
  else callback(null, first.address, first.family);
}

/**
 * A `lookup` for `net.connect`/`tls.connect` (the `connect` option of an undici Agent): the addresses the socket
 * connects to are the ones checked here, at connect time. Any non-public address refuses the host, as in
 * `checkPublicUrl`.
 */
export function checkedLookup(resolve: HostResolver) {
  return function lookupChecked(host: string, options: { all?: boolean; family?: number }, callback: LookupCallback): void {
    resolve(host).then(
      (addrs) => answer(host, addrs, options, callback),
      (e: unknown) => callback(e instanceof Error ? e : new Error(String(e))),
    );
  };
}

/** How a `publicOnly` request is sent so that it connects only to checked addresses (see the module comment). */
export type Pinning = { readonly _tag: "dispatcher"; readonly dispatcher: object } | { readonly _tag: "address" };

type AgentClass = new (options: object) => { dispatch?: unknown };

/** Node's global undici dispatcher, by the symbols Node 24 (`.1`) and Node 26 (`.2`, `.1` is a wrapper) use. */
const DISPATCHER_SYMBOLS = [Symbol.for("undici.globalDispatcher.2"), Symbol.for("undici.globalDispatcher.1")];

/**
 * Global dispatcher classes whose options take `connect` for their direct connections: the plain `Agent`, and
 * `EnvHttpProxyAgent` (NODE_USE_ENV_PROXY=1), which reads HTTP(S)_PROXY / NO_PROXY from the env like the global one
 * and hands `connect` only to its direct (NO_PROXY) agent: its proxy agents ignore it. Ours reads `process.env` at
 * creation, so a global one built from other options (`http.setGlobalProxyFromEnv(customEnv)`, env changed after
 * startup) could route differently; the app does neither.
 */
const AGENT_CLASSES = new Set(["Agent", "EnvHttpProxyAgent"]);

/** The undici dispatcher class behind the global fetch, when the runtime's fetch is undici (Node). */
function agentClass(): AgentClass | undefined {
  const g = globalThis as Record<symbol, unknown>;
  for (const s of DISPATCHER_SYMBOLS) {
    const d = g[s];
    const ctor: unknown = typeof d === "object" && d !== null ? d.constructor : undefined;
    // not Node 26's `.1` wrapper: it takes a dispatcher, not connect options
    if (typeof ctor === "function" && AGENT_CLASSES.has(ctor.name)) return ctor as AgentClass;
  }
  return undefined;
}

function makeDispatcher(Agent: AgentClass, connect: Record<string, unknown>): object | undefined {
  try {
    const d = new Agent({ connect });
    return typeof d.dispatch === "function" ? d : undefined;
  } catch {
    return undefined;
  }
}

/** Node's fetch creates its global dispatcher on first use; a data: URL wakes it without any network. */
const wakeDispatcher = Effect.suspend(() =>
  agentClass() ? Effect.void : Effect.promise(() => globalThis.fetch("data:,").then((r) => r.arrayBuffer(), () => undefined).catch(() => undefined)),
);

/** The pinning this runtime supports, for requests resolved with `resolve`. Build once and keep it (Upstream does). */
export const detectPinning = Effect.fn("core.detectPinning")(function* (resolve: HostResolver): Effect.fn.Return<Pinning> {
  yield* wakeDispatcher;
  const Agent = agentClass();
  const dispatcher = Agent && makeDispatcher(Agent, { lookup: checkedLookup(resolve) });
  return dispatcher ? { _tag: "dispatcher", dispatcher } : { _tag: "address" };
});

/**
 * What the runtime trusts by default, NODE_EXTRA_CA_CERTS and the system store (when asked for) included: a `ca`
 * option replaces that list. Older runtimes (Bun 1.2.0) lack `getCACertificates`, so no named import.
 */
function trustedRoots(): readonly string[] {
  const get = (tls as { getCACertificates?: (type: "default") => string[] }).getCACertificates;
  return get ? get("default") : tls.rootCertificates;
}

/**
 * Fetch options that complete the chain of a server that sends its own certificate only: the runtime's roots plus the
 * intermediates it leaves out. Verification stays as strict (the intermediate must chain to a root). `tls` is Bun's
 * option, `dispatcher` Node's; each runtime ignores the other. Behind NODE_USE_ENV_PROXY a proxied connection does
 * not get them.
 */
export const completingChain = Effect.fn("core.completingChain")(function* (intermediates: readonly string[]): Effect.fn.Return<Record<string, unknown>> {
  const ca = [...trustedRoots(), ...intermediates];
  yield* wakeDispatcher;
  const Agent = agentClass();
  const dispatcher = Agent && makeDispatcher(Agent, { ca });
  return { tls: { ca }, ...(dispatcher ? { dispatcher } : {}) };
});

/** What actually goes on the wire for a checked hop: URL, headers and extra fetch options. */
export interface Wire {
  url: string;
  headers: Record<string, string>;
  init: Record<string, unknown>;
}

/** The address to connect to: the first IPv4 one, else the first (all were checked). */
function preferred(addrs: readonly LookupAddress[]): LookupAddress | undefined {
  return addrs.find((a) => a.family === 4) ?? addrs[0];
}

/** Bun's `tls` fetch option: SNI and the certificate check for the host name, not the address connected to. */
function tlsFor(host: string): Record<string, unknown> {
  return { serverName: host, checkServerIdentity: (_address: string, cert: PeerCertificate) => tls.checkServerIdentity(host, cert) };
}

/** The request for `target` sent so that it reaches only a checked address. */
export function pinnedWire(target: PublicTarget, pin: Pinning, headers: Record<string, string>): Wire {
  const url = target.url.toString();
  if (target.literal) return { url, headers, init: {} };
  if (pin._tag === "dispatcher") return { url, headers, init: { dispatcher: pin.dispatcher } };
  const addr = preferred(target.addresses);
  if (!addr) return { url, headers, init: {} };
  const wired = new URL(url);
  wired.hostname = addr.family === 6 ? `[${addr.address}]` : addr.address;
  const init = target.url.protocol === "https:" ? { tls: tlsFor(target.host) } : {};
  return { url: wired.toString(), headers: { ...headers, host: target.url.host }, init };
}

/** Whether a fetch failure is `checkedLookup` refusing the connection (somewhere in its `cause` chain). */
export function isNotPublicRefusal(error: unknown): boolean {
  let e: unknown = error;
  for (let depth = 0; depth < 6 && typeof e === "object" && e !== null; depth++) {
    if ((e as { code?: unknown }).code === NOT_PUBLIC_CODE) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}
