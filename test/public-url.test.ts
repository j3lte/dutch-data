import { describe, expect, test } from "bun:test";
import { inCidr, ipv6Hextets, isNonPublicIp, parseCidr } from "../src/net/public-url.ts";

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
