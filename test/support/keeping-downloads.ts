/** The link mode of `serve` without a server: each file that a tool offers is kept in memory, as one text. */
import { Effect } from "effect";
import { Downloads, type FileWriter } from "../../src/core/downloads.ts";

export function keepingDownloads(files: string[]) {
  return Downloads.of({
    mode: "link",
    offer: () => Effect.die(new Error("no link to a document here")),
    offerFile: <E, R>(_file: unknown, write: FileWriter<E, R>) => {
      const parts: string[] = [];
      const add = (part: string) => Effect.sync(() => void parts.push(part));
      return Effect.map(write(add), () => {
        const text = parts.join("");
        files.push(text);
        return { _tag: "link" as const, url: `https://mcp.example.org/download/${files.length}`, expiresAt: 0, downloads: 5, bytes: Buffer.byteLength(text) };
      });
    },
  });
}
