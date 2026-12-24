// The real docs: generated parts fresh, handwritten parts there, every command line in them parses, every link leads
// somewhere. Offline.
import { describe, expect, test } from "bun:test";
import { docProblems, readDocs } from "../scripts/gen-docs.ts";
import { exampleProblem, examples, linkProblem, links } from "./support/doc-checks.ts";

const docs = await readDocs();
const pages = [...docs.pages].map(([name, text]) => ({ file: `docs/sources/${name}`, text }));
const files = [{ file: "README.md", text: docs.readme }, ...pages];

test("no problems: run `bun run docs`, then write what it asks for", () => {
  expect(docProblems(docs)).toEqual([]);
});

describe.each(files)("$file", ({ file, text }) => {
  test("every example runs as written", async () => {
    const readme = file === "README.md";
    const problems = await Promise.all(examples(text).map(async (line) => [line, await exampleProblem(line, docs.help, readme)] as const));
    expect(problems.filter(([, problem]) => problem !== undefined)).toEqual([]);
  });

  test("every link leads somewhere", () => {
    expect(links(text).flatMap((link) => (linkProblem(file, link) ? [`${link}: ${linkProblem(file, link)}`] : []))).toEqual([]);
  });
});

test("the README has no relative file link: npmjs.com shows it too", () => {
  expect(links(docs.readme).filter((l) => !/^(?:#|[a-z][a-z0-9+.-]*:)/i.test(l))).toEqual([]);
});

// a checker that finds nothing proves nothing
describe("the checker", () => {
  const help = new Map([["ndw travel-times", "--bij <place>  near\n--km 10  radius"]]);

  test.each([
    ["dutch-data cbs population Utrecht --period 2025"],
    ["bunx --bun @j3lte/dutch-data cbs population Utrecht,Amersfoort --period 2015..2025"],
    ['npx -y @j3lte/dutch-data pdok address "Dam 1, Amsterdam" --json   # a comment'],
    ["dutch-data --env-file ~/dutch-data.env dso documents Utrecht"],
    ["dutch-data map get gemeente --year 2025 --download gemeenten.geojson"],
    ["dutch-data map list water"],
    ["dutch-data sources --details"],
    ["dutch-data ndw travel-times --bij Utrecht --km=5 > out.ndjson"],
    ['dutch-data cache query cbs "select 1"'],
    ["dutch-data mcp --json"],
  ])("accepts %s", async (line) => {
    expect(await exampleProblem(line, help)).toBeUndefined();
  });

  test.each([
    ["an unknown source", "dutch-data nope things", "unknown source"],
    ["an unknown tool", "dutch-data cbs nope", "unknown command"],
    ["an unknown flag", "dutch-data cbs population Utrecht --nope 1", "unknown flag"],
    ["a missing required argument", "dutch-data cbs query", "table"],
    ["a bad enum value", "dutch-data cbs query 03759ned --level planet", "level"],
    ["a boolean with a value", "dutch-data cbs query 03759ned --count-only true", "unexpected argument"],
    ["an unknown flag of a CLI-only command", "dutch-data ndw travel-times --nope", "unknown flag"],
    ["a bad map projection", "dutch-data map get gemeente --projection x", "projectie"],
    ["map get without a type", "dutch-data map get", "region type"],
    ["an unknown cache command", "dutch-data cache drop", "cache command"],
    ["a placeholder", "dutch-data <source> <command> --help", "placeholder"],
  ])("refuses %s", async (_name, line, problem) => {
    expect(await exampleProblem(line, help)).toContain(problem);
  });

  test("a README may name a placeholder", async () => {
    expect(await exampleProblem("dutch-data <source> <command> --help", help, true)).toBeUndefined();
  });

  test("takes the commands of sh blocks only, continuation lines joined", () => {
    expect(examples("dutch-data a\n```sh\ndutch-data b \\\n  --c\necho x\n```\n```text\ndutch-data d\n```\n")).toEqual(["dutch-data b --c"]);
  });

  test.each([
    ["a missing file", "docs/sources/cbs.md", "gone.md", "no such file"],
    ["a missing anchor", "docs/sources/cbs.md", "#gone", "no such anchor"],
    ["a missing anchor in another file", "docs/sources/cbs.md", "../../README.md#gone", "no such anchor"],
    ["an absolute link to a missing file", "README.md", "https://github.com/j3lte/dutch-data/blob/main/docs/gone.md", "no such file"],
  ])("finds %s", (_name, file, link, problem) => {
    expect(linkProblem(file, link)).toBe(problem);
  });
});
