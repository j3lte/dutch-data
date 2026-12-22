/**
 * Run by chain.test.ts in a process of its own (the runtime reads NODE_EXTRA_CA_CERTS at start), under Bun and Node:
 * fetch `url` with or without the completing options, print the status or the error code.
 */
import { readFileSync } from "node:fs";
import { Effect } from "effect";
import { completingChain } from "../../../src/core/http/public-url.ts";

const [url = "", intermediate = ""] = process.argv.slice(2);

const init = intermediate === "" ? {} : await Effect.runPromise(completingChain([readFileSync(intermediate, "utf8")]));
try {
  const res = await fetch(url, init);
  console.log(res.status);
} catch (e) {
  const err = e as { code?: string; cause?: { code?: string } };
  console.log(err.cause?.code ?? err.code ?? "failed");
}
process.exit(0);
