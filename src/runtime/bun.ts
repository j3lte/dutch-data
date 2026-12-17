/** Platform layers for Bun. Loaded only on Bun, through `loadPlatform()` (dynamic import). */
import { BunHttpServer, BunRuntime, BunStdio } from "@effect/platform-bun";
import type { Platform } from "./index.ts";
import { signalTeardown } from "./teardown.ts";

export const platform: Platform = {
  stdio: BunStdio.layer,
  httpServer: (o) => BunHttpServer.layer({ hostname: o.host, port: o.port }),
  runMain: (effect) => BunRuntime.runMain(effect, { teardown: signalTeardown() }),
};
