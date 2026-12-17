/** Platform layers for Node. Loaded only on Node, through `loadPlatform()` (dynamic import). */
import { createServer } from "node:http";
import { NodeHttpServer, NodeRuntime, NodeStdio } from "@effect/platform-node";
import type { Platform } from "./index.ts";
import { signalTeardown } from "./teardown.ts";

export const platform: Platform = {
  stdio: NodeStdio.layer,
  httpServer: (o) => NodeHttpServer.layer(() => createServer(), { host: o.host, port: o.port }),
  runMain: (effect) => NodeRuntime.runMain(effect, { teardown: signalTeardown() }),
};
