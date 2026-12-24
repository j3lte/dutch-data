import { describe, expect, test } from "bun:test";
import { parseEnvFile } from "../../src/lib/env-file.ts";

describe("parseEnvFile", () => {
  test.each<[string, string, Record<string, string>]>([
    ["KEY=value lines, blank lines and # comments", "# keys\n\nA=1\n  # indented\nB=two words\n", { A: "1", B: "two words" }],
    ["export, CRLF and a BOM", "\uFEFFexport A=1\r\nexport\tB=2\r\n", { A: "1", B: "2" }],
    ["quotes keep their content: no escapes, no expansion, # stays", `A="x # y"\nB='\${HOME}\\n'\nC="" # empty\n`, { A: "x # y", B: "${HOME}\\n", C: "" }],
    [" # after an unquoted value is a comment, a # without space is not", "A=abc # note\nB=a#b\nC= # only a comment\nD=#x\n", { A: "abc", B: "a#b", C: "", D: "#x" }],
    ["= inside a value, a later line wins", "A=x=y\nA=z=w\n", { A: "z=w" }],
    ["a name like a prototype property is only a name", "__proto__=1\n", Object.fromEntries([["__proto__", "1"]])],
  ])("%s", (_, text, values) => {
    expect(parseEnvFile(text)).toEqual({ values });
  });

  test.each<[string, string, number]>([
    ["no =", "A=1\njust-a-key\n", 2],
    ["a bad name", "1A=x\n", 1],
    ["space before =", "A =x\n", 1],
    ["an open quote", '\nA="x\n', 2],
    ["text after the closing quote", "A='x'y\n", 1],
    ["a NUL byte (a UTF-16 file, or a value no process can take)", "A=1\nB=x\0y\n", 2],
  ])("%s: the line number and nothing of the line", (_, text, line) => {
    expect(parseEnvFile(text)).toEqual({ line });
  });
});
