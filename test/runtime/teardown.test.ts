/** The shutdown deadline of `signalTeardown`, in real processes: only there do signals and exit codes exist. */
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

const FIXTURE = join(import.meta.dir, "..", "fixtures", "teardown.ts");
/** Far past the test's own time limit: a test that needs the deadline to pass fails. */
const NEVER_MS = 600_000;

const children: ChildProcess[] = [];
// a case that fails by timing out must not leave its child behind
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

/** Start the fixture, send `signal` once it is ready, and report how it ended. */
function signalled(mode: string, deadlineMs: number, signal: NodeJS.Signals, extra: string[] = []): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string }> {
  const child = spawn(process.execPath, [FIXTURE, mode, String(deadlineMs), ...extra], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const before = stdout.includes("ready");
    stdout += chunk;
    if (!before && stdout.includes("ready")) child.kill(signal);
  });
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, killedBy) => resolve({ code, signal: killedBy, stdout }));
  });
}

describe("signalTeardown's shutdown deadline", () => {
  test.each([
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const)("%s: a shutdown that never finishes exits with %d once the deadline passed", async (signal, code) => {
    expect(await signalled("stuck", 50, signal)).toEqual({ code, signal: null, stdout: "ready\n" });
  });

  test.each([
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const)("%s: a normal shutdown runs its finalizers and exits with %d at once", async (signal, code) => {
    expect(await signalled("stops", NEVER_MS, signal)).toEqual({ code, signal: null, stdout: "ready\nclosed\n" });
  });

  test("the deadline does not keep a process alive whose work ended", async () => {
    expect(await signalled("drains", NEVER_MS, "SIGTERM")).toEqual({ code: 0, signal: null, stdout: "ready\n" });
  });

  test.each(["SIGTERM", "SIGINT"] as const)("%s after the work ended with code 0 ends the process by its default action", async (signal) => {
    expect(await signalled("lingers", NEVER_MS, signal)).toEqual({ code: null, signal, stdout: "ready\n" });
  });

  test.each([
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const)("a second signal after %s starts no other deadline: it exits with %d", async (first, code) => {
    // the fixture never prints `ready` here, so no signal is sent from outside
    expect(await signalled("twice", NEVER_MS, first, [first])).toEqual({ code, signal: null, stdout: "1 deadline\n" });
  });
});
