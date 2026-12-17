/** Platform layers for Node. Loaded only on Node, through `loadPlatform()` (dynamic import). */
import { createServer } from "node:http";
import { NodeHttpServer, NodeRuntime, NodeStdio } from "@effect/platform-node";
import type { Platform } from "./index.ts";
import { signalTeardown } from "./teardown.ts";

// disablePreemptiveShutdown: see bun.ts (interrupt in-flight calls on shutdown, no 20 s drain)
export const platform: Platform = {
  stdio: NodeStdio.layer,
  httpServer: (o) => NodeHttpServer.layer(() => createServer(), { host: o.host, port: o.port, disablePreemptiveShutdown: true }),
  runMain: (effect) => NodeRuntime.runMain(effect, { teardown: signalTeardown() }),
};
