import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit } from "effect";
import { ConfigError, SourceUnavailable, ToolInputError, ToolTimeout, UpstreamError, clientMessage, fromPure, isCounted, isFallbackEligible, isTooLarge, type UpstreamReason } from "../../src/core/errors.ts";

const now = 1_000_000;
const msg = (e: unknown) => clientMessage(Cause.fail(e), now);
const upstream = (o: { reason: UpstreamReason; status?: number }) => new UpstreamError({ source: "tk", status: o.status ?? 0, message: "m", reason: o.reason });

describe("clientMessage", () => {
  test("ToolInputError with hint", () => {
    expect(msg(new ToolInputError({ message: "bad", hint: "try x" }))).toEqual({ message: "bad\ntry x", expected: true });
    expect(msg(new ToolInputError({ message: "bad" }))).toEqual({ message: "bad", expected: true });
  });
  test("UpstreamError", () => {
    expect(msg(new UpstreamError({ source: "tk", status: 503, message: "503 Service Unavailable", reason: "status" }))).toEqual({ message: "tk upstream error (HTTP 503): 503 Service Unavailable", expected: true });
    expect(msg(new UpstreamError({ source: "cbs", status: 0, message: "timeout after 15000 ms", reason: "timeout" })).message).toBe("cbs upstream error: timeout after 15000 ms");
  });
  test("a message that names the status does not get it twice", () => {
    const error = new UpstreamError({ source: "x", status: 401, message: "the API refused the key (HTTP 401)", reason: "refused" });
    expect(msg(error).message).toBe("x upstream error: the API refused the key (HTTP 401)");
  });
  test("half an emoji in an expected message becomes U+FFFD; a whole one stays", () => {
    const cut = "ab\ud83d";
    expect(msg(new ToolInputError({ message: cut, hint: "\ude00cd" })).message).toBe("ab\ufffd\n\ufffdcd");
    expect(msg(new UpstreamError({ source: "tk", status: 0, message: cut, reason: "network" })).message).toBe("tk upstream error: ab\ufffd");
    expect(msg(new ToolInputError({ message: "ok \ud83d\ude00" })).message).toBe("ok \ud83d\ude00");
  });
  test("SourceUnavailable and ToolTimeout", () => {
    expect(msg(new SourceUnavailable({ source: "tk", until: now + 30_000 })).message).toBe("tk upstream unavailable: cut off after repeated failures, retry in 30 s");
    expect(msg(new ToolTimeout({ tool: "cbs_query", seconds: 180 })).message).toBe("cbs_query did not finish within 180 s");
  });
  test("defects, interrupts and unknown failures are generic", () => {
    const generic = { message: "Internal error while running the tool.", expected: false };
    expect(clientMessage(Cause.die(new Error("boom")), now)).toEqual(generic);
    expect(clientMessage(Cause.interrupt(1), now)).toEqual(generic);
    expect(msg(new ConfigError({ message: "x" }))).toEqual(generic);
  });
});

describe("classification", () => {
  test("isCounted", () => {
    expect(isCounted(upstream({ reason: "status", status: 404 }))).toBe(false);
    expect(isCounted(upstream({ reason: "status", status: 429 }))).toBe(true);
    expect(isCounted(upstream({ reason: "status", status: 500 }))).toBe(true);
    expect(isCounted(upstream({ reason: "network" }))).toBe(true);
    expect(isCounted(upstream({ reason: "timeout" }))).toBe(true);
    expect(isCounted(upstream({ reason: "refused" }))).toBe(false);
    expect(isCounted(upstream({ reason: "overloaded" }))).toBe(false);
    expect(isCounted(new Error("x"))).toBe(false);
  });
  test("isFallbackEligible", () => {
    expect(isFallbackEligible(upstream({ reason: "deadline" }))).toBe(true);
    expect(isFallbackEligible(upstream({ reason: "refused" }))).toBe(false);
    expect(isFallbackEligible(upstream({ reason: "overloaded" }))).toBe(true);
    expect(isFallbackEligible(upstream({ reason: "network" }))).toBe(true);
    expect(isFallbackEligible(new SourceUnavailable({ source: "tk", until: 1 }))).toBe(true);
    expect(isFallbackEligible(new ToolInputError({ message: "x" }))).toBe(false);
  });
  test("Error.message equals the field", () => {
    expect(new ToolInputError({ message: "bad" }).message).toBe("bad");
    expect(new ConfigError({ message: "cfg" }).message).toBe("cfg");
  });
});

describe("fromPure", () => {
  test("a thrown ToolInputError or UpstreamError becomes the failure; the value passes through", async () => {
    const bad = new ToolInputError({ message: "bad", hint: "h" });
    expect(await Effect.runPromise(Effect.flip(fromPure(() => { throw bad; })))).toBe(bad);
    const up = upstream({ reason: "refused" });
    expect(await Effect.runPromise(Effect.flip(fromPure(() => { throw up; })))).toBe(up);
    expect(await Effect.runPromise(fromPure(() => 42))).toBe(42);
  });
  test("anything else thrown is a defect", async () => {
    const exit = await Effect.runPromiseExit(fromPure(() => { throw new TypeError("bug"); }));
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
  });
});

describe("isTooLarge", () => {
  const err = (reason: "refused" | "network", message: string) => new UpstreamError({ source: "x", status: 0, message, reason });
  test("only Upstream's refusal of an oversized body", () => {
    expect(isTooLarge(err("refused", "response too large (over 64 MB)"))).toBe(true);
    expect(isTooLarge(err("refused", "not a valid URL"))).toBe(false);
    expect(isTooLarge(err("network", "response too large"))).toBe(false);
    expect(isTooLarge(new Error("response too large"))).toBe(false);
  });
});
