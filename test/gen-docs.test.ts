// The generated docs, proved with fake sources: which key case a source is in decides what its page says and where.
import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { buildDocs, docProblems, type DocsInput } from "../scripts/gen-docs.ts";
import { handwrittenProblems, SCAFFOLD } from "../scripts/docs/handwritten.ts";
import { keyStatus, renderKeys } from "../scripts/docs/keys.ts";
import { between, escapeCell, escapeText, githubSlug } from "../scripts/docs/markdown.ts";
import type { SourceEnvName } from "../src/core/config.ts";
import type { KeyInfo } from "../src/core/keys.ts";
import { boolDefault, intDefault, oneOfDefault, optBool, optInt, str } from "../src/core/schema.ts";
import { defineTool, type Source, type ToolDef } from "../src/core/tool.ts";

const A = "A_KEY" as SourceEnvName;
const B = "B_KEY" as SourceEnvName;

function key(name: SourceEnvName): KeyInfo {
  return { name, header: "x-api-key", hosts: ["api.example.org"], unlocks: `the ${name} data`, request: "https://example.org/keys" };
}

function tool(name: string, extra: Partial<ToolDef> = {}): ToolDef {
  return { ...defineTool({ name, title: `Title of ${name}`, description: `Does ${name}.`, parameters: Schema.Struct({}), readOnly: true, handler: () => null as never }), ...extra };
}

function source(extra: Partial<Source> = {}): Source {
  return { id: "fake", name: "Fake data", homepage: "https://example.org", description: "Fake figures. More.", defaultTtlSeconds: 0, tools: [tool("fake_a"), tool("fake_b")], ...extra };
}

const HANDWRITTEN = `## Example questions

- One?
- Two?

## Sample answers

### One?

\`\`\`sh
dutch-data fake a
\`\`\`

Answer on 2026-01-02:

> Fine.

## Known limits

- One.
`;

const README = "# x\n\n<!-- sources:start -->\n<!-- sources:end -->\n\n<!-- keys:start -->\n<!-- keys:end -->\ntail\n";

function input(list: readonly Source[], extra: Partial<DocsInput> = {}): DocsInput {
  return { list, help: new Map(), readme: README, pages: new Map(), ...extra };
}

/** The page of one fake source, as `bun run docs` creates it. */
function page(s: Source): string {
  return buildDocs(input([s])).pages.get("fake.md") as string;
}

/** The first non-blank line after the title. */
function underTitle(text: string): string {
  const lines = text.split("\n");
  const title = lines.findIndex((l) => l.startsWith("# "));
  return lines.slice(title + 1).find((l) => l.trim() !== "") as string;
}

/** The page's `## ` headings, fenced blocks aside (none of these pages has one there). */
function headings(text: string): string[] {
  return text.split("\n").filter((l) => l.startsWith("## "));
}

describe("markdown", () => {
  test.each([
    ["CBS StatLine (`cbs`)", "cbs-statline-cbs"],
    ["Basiswettenbestand (wetten.overheid.nl) (`wetten`)", "basiswettenbestand-wettenoverheidnl-wetten"],
    ["Rijksfinanciën (rijksbegroting and subsidies) (`rijksfin`)", "rijksfinanciën-rijksbegroting-and-subsidies-rijksfin"],
    ["Boundary maps (`dutch_data_map`)", "boundary-maps-dutch_data_map"],
  ])("githubSlug(%s)", (heading, slug) => {
    expect(githubSlug(heading)).toBe(slug);
  });

  test.each([
    ["plain", "Just text.", "Just text."],
    ["angle bracket", "a <regio> here", "a \\<regio> here"],
    ["star", "`GM*` or GM*", "`GM*` or GM\\*"],
    ["underscore inside a word stays", "use dso_rules", "use dso_rules"],
    ["underscore that could emphasise", "_all_ of x_", "\\_all\\_ of x\\_"],
    ["one dollar stays", "costs $5", "costs $5"],
    ["two dollars are math", "$filter and $top", "\\$filter and \\$top"],
    ["dollars in code do not count", "`$filter` and $top", "`$filter` and $top"],
    ["a URL is left alone", "see https://example.org/_search", "see https://example.org/_search"],
    ["double backticks", "`` a`<b `` <c>", "`` a`<b `` \\<c>"],
    ["pipe outside a table", "a|b", "a|b"],
  ])("escapeText: %s", (_name, from, to) => {
    expect(escapeText(from)).toBe(to);
  });

  test("escapeCell also escapes pipes, in code too, and keeps one line", () => {
    expect(escapeCell("a|b `c|d`\n <e>")).toBe("a\\|b `c\\|d` \\<e>");
  });

  test("between replaces only what is between the markers", () => {
    expect(between("a\n<!-- x:start -->\nold\n<!-- x:end -->\nb\n", "x", "new\n", "f.md")).toBe("a\n<!-- x:start -->\n\nnew\n\n<!-- x:end -->\nb\n");
  });

  test.each([
    ["missing end", "<!-- x:start -->"],
    ["wrong order", "<!-- x:end -->\n<!-- x:start -->"],
    ["twice", "<!-- x:start -->\n<!-- x:start -->\n<!-- x:end -->"],
  ])("between refuses broken markers: %s", (_name, text) => {
    expect(() => between(text, "x", "new", "f.md")).toThrow("f.md");
  });
});

const KEY_CASES = [
  { name: "no key", s: source(), status: "no", remark: false, section: false },
  { name: "optional", s: source({ keys: [key(A)] }), status: "optional", remark: false, section: true },
  { name: "required for the source", s: source({ keys: [key(A)], requiresEnv: [A] }), status: "required", remark: true, section: true },
  {
    name: "required by every tool",
    s: source({ keys: [key(A), key(B)], tools: [tool("fake_a", { requiresEnv: [A] }), tool("fake_b", { requiresOneOf: [A, B] })] }),
    status: "required",
    remark: true,
    section: true,
  },
  { name: "some tools", s: source({ keys: [key(A)], tools: [tool("fake_a", { requiresEnv: [A] }), tool("fake_b")] }), status: "for some tools", remark: true, section: true },
] as const;

describe.each(KEY_CASES)("key case: $name", ({ s, status, remark, section }) => {
  const text = page(s);

  test("status", () => {
    expect(keyStatus(s)).toBe(status);
    expect(text).toContain(`- API key: ${status}`);
  });

  test("a remark, directly under the title, only when a key is required", () => {
    expect(underTitle(text).startsWith("> **API key required")).toBe(remark);
    expect(text.includes("> **API key")).toBe(remark);
  });

  test("an API keys section, last, or none", () => {
    expect(headings(text).includes("## API keys")).toBe(section);
    if (section) expect(headings(text).at(-1)).toBe("## API keys");
  });
});

describe("key texts", () => {
  test("the remark of a source that needs one of two keys", () => {
    const s = source({ keys: [key(A), key(B)], tools: [tool("fake_a", { requiresEnv: [A] }), tool("fake_b", { requiresOneOf: [A, B] })] });
    expect(underTitle(page(s))).toBe("> **API key required.** `A_KEY` unlocks the A_KEY data; `B_KEY` unlocks the B_KEY data. Without a key its tools are hidden. See [API keys](#api-keys).");
  });

  test("some tools: the remark names them, the section says what works without", () => {
    const text = page(source({ keys: [key(A)], tools: [tool("fake_a", { requiresEnv: [A] }), tool("fake_b")] }));
    expect(underTitle(text)).toStartWith("> **API key required for some tools** (`fake_a`). `A_KEY` unlocks");
    expect(text).toContain("Without a key these tools are hidden: `fake_a`. The other tools work without one.");
  });

  test("optional: every tool works without it", () => {
    const text = page(source({ keys: [key(A)] }));
    expect(text).toContain("Every tool works without it.");
    expect(text).toContain("| `A_KEY` | optional | the A_KEY data | <https://example.org/keys> |");
    expect(text).toContain("../../README.md#where-to-set-a-key");
  });

  test("renderKeys: one row per key, with what needs it", () => {
    const s = source({ keys: [key(A), key(B)], tools: [tool("fake_a", { requiresEnv: [A] }), tool("fake_b", { requiresOneOf: [A, B] })] });
    expect(renderKeys([s]).split("\n")[2]).toBe("| `A_KEY` | the A_KEY data | `fake_a`, `fake_b` (one of `A_KEY`, `B_KEY`) | <https://example.org/keys> |");
    const commands = new Map([["feed", { summary: "s", run: () => undefined as never }]]);
    expect(renderKeys([source({ keys: [key(A)], requiresEnv: [A], commands })])).toContain("`fake_a`, `fake_b`, `dutch-data fake feed`");
    expect(renderKeys([source({ keys: [key(A)] })])).toContain("| the A_KEY data | optional |");
  });
});

describe("reference", () => {
  const find = defineTool({
    name: "fake_find",
    title: "Find",
    description: "Find <things>.",
    parameters: Schema.Struct({
      query: str("What | to find."),
      limit: intDefault("Rows.", 20, { min: 1, max: 100 }),
      sort: oneOfDefault("Order.", ["date", "name"], "date"),
      from: optInt("Start.", { min: 0, max: Number.MAX_SAFE_INTEGER }),
      year: optInt("Year.", { min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER }),
    }),
    readOnly: true,
    positional: ["query"],
    handler: () => null as never,
  });
  const commands = new Map([["feed", { summary: "The feed", run: () => undefined as never }]]);
  const s = source({ tools: [find, tool("fake_raw", { raw: true })], commands });
  const text = buildDocs(input([s], { help: new Map([["fake feed", "dutch-data fake feed [--x]"]]) })).pages.get("fake.md") as string;

  test("a page with a boolean says once how to switch one off; other pages do not", () => {
    const flags = defineTool({
      name: "fake_flags",
      description: "Flags.",
      parameters: Schema.Struct({ metaOnly: boolDefault("Meta.", false), full: optBool("Full.") }),
      readOnly: true,
      handler: () => null as never,
    });
    const both = page(source({ tools: [flags, { ...flags, name: "fake_more" }] }));
    expect(both).toContain("| `metaOnly` | `--meta-only` | boolean | `false` | Meta. |");
    expect(both.split("`--no-<flag>`")).toHaveLength(2);
    expect(text).not.toContain("--no-<flag>");
  });

  test("a page with a list says once how to write one, and counts its items", () => {
    const list = (min?: number, max?: number) => {
      const checks = [...(min === undefined ? [] : [Schema.isMinLength(min)]), ...(max === undefined ? [] : [Schema.isMaxLength(max)])] as const;
      const base = Schema.Array(Schema.String);
      return checks.reduce((s, c) => s.check(c), base);
    };
    const lists = defineTool({
      name: "fake_lists",
      description: "Lists.",
      parameters: Schema.Struct({ box: list(4, 4), one: list(1), few: list(1, 5), any: list() }),
      readOnly: true,
      handler: () => null as never,
    });
    const out = page(source({ tools: [lists] }));
    expect(out).toContain("| `box` | `--box` | list of string, exactly 4 items | required |");
    expect(out).toContain("| `one` | `--one` | list of string, at least 1 item | required |");
    expect(out).toContain("| `few` | `--few` | list of string, 1–5 items | required |");
    expect(out).toContain("| `any` | `--any` | list of string | required |");
    expect(out.split("or repeat the flag")).toHaveLength(2);
    expect(text).not.toContain("or repeat the flag");
  });

  test.each([
    ["a row per tool", "| [`fake_find`](#fake_find) | Find |"],
    ["a section per tool", "### `fake_find`\n\nFind \\<things>.\n\n```text\ndutch-data fake find <query> [flags]\n```"],
    ["a required parameter", "| `query` | `--query` | string | required | What \\| to find. |"],
    ["a range and a default", "| `limit` | `--limit` | integer, 1–100 | `20` | Rows. |"],
    ["no bounds where the schema has the smallest and largest integer", "| `year` | `--year` | integer |  | Year. |"],
    ["no upper bound where the schema has the largest integer", "| `from` | `--from` | integer, at least 0 |  | Start. |"],
    ["allowed values", "| `sort` | `--sort` | one of `date`, `name` | `date` | Order. |"],
    ["a raw tool", "Hidden with `RAW_TOOLS=false`."],
    ["no parameters", "No parameters."],
    ["a CLI-only command with its help", "## CLI only commands\n\n### `dutch-data fake feed`\n\nThe feed.\n\n```text\ndutch-data fake feed [--x]\n```"],
  ])("%s", (_name, expected) => {
    expect(text).toContain(expected);
  });
});

describe("README and index", () => {
  const out = buildDocs(input([source()]));

  test("the README table keeps the old anchor and links absolutely", () => {
    expect(out.readme).toContain('| <a id="fake-data-fake"></a>[Fake data](https://github.com/j3lte/dutch-data/blob/main/docs/sources/fake.md) (`fake`) | Fake figures. | 2 | no |');
    expect(out.readme).toContain('<a id="boundary-maps-dutch_data_map"></a>');
    expect(out.readme).toEndWith("tail\n");
  });

  test("the index links relatively, without anchors", () => {
    const index = out.pages.get("README.md") as string;
    expect(index).toStartWith("# ");
    expect(index).toContain("| [Fake data](fake.md) (`fake`) | Fake figures. | 2 | no |");
    expect(index).toContain("[Boundary maps](map.md)");
    expect(index).not.toContain("<a id=");
    expect(index).toContain("### `dutch_data_sources`");
    expect(index).toContain("dutch-data sources [flags]");
  });

  test("the map has a page", () => {
    const map = out.pages.get("map.md") as string;
    expect(map).toContain("# Boundary maps (`dutch_data_map`)");
    expect(map).toContain("dutch-data map get <regio> [flags]");
    expect(map).not.toContain("## API keys");
  });
});

describe("the handwritten part", () => {
  test("a complete one passes", () => {
    expect(handwrittenProblems(HANDWRITTEN)).toEqual([]);
  });

  test("the scaffold is refused", () => {
    expect(handwrittenProblems(SCAFFOLD).join()).toContain("TODO");
  });

  test.each([
    ["nothing", "", "## Example questions"],
    ["wrong order", HANDWRITTEN.replace("## Example questions", "## Zzz"), "## Example questions"],
    ["one question", HANDWRITTEN.replace("- Two?\n", ""), "2 to 4"],
    ["no sample", HANDWRITTEN.replace("### One?", "One?"), "1 or 2"],
    ["no sh block", HANDWRITTEN.replace("```sh", "```text"), "sh"],
    ["no date", HANDWRITTEN.replace("Answer on 2026-01-02:", "Answer:"), "Answer on"],
    ["no limit", HANDWRITTEN.replace("- One.\n", ""), "Known limits"],
  ])("%s", (_name, text, problem) => {
    expect(handwrittenProblems(text).join("\n")).toContain(problem);
  });

  test.each(["Answer on 2026-01-02 at 15:05:", "Answer on 2026-01-02, hour ending 14:00:"])("a live answer may name its time: %s", (lead) => {
    expect(handwrittenProblems(HANDWRITTEN.replace("Answer on 2026-01-02:", lead))).toEqual([]);
  });

  test("a heading inside a fenced block is not a heading", () => {
    expect(handwrittenProblems(HANDWRITTEN.replace("dutch-data fake a", "## not a heading\ndutch-data fake a"))).toEqual([]);
  });
});

describe("docProblems", () => {
  const list = [source()];

  /** Docs that are complete and fresh. */
  function fresh(): DocsInput {
    const out = buildDocs(input(list));
    const pages = new Map(out.pages);
    for (const name of ["fake.md", "map.md"]) pages.set(name, (pages.get(name) as string).replace(SCAFFOLD, HANDWRITTEN));
    return input(list, { readme: out.readme, pages });
  }

  function withPage(name: string, edit: (text: string) => string): DocsInput {
    const base = fresh();
    return { ...base, pages: new Map(base.pages).set(name, edit(base.pages.get(name) as string)) };
  }

  test("none when fresh", () => {
    expect(docProblems(fresh())).toEqual([]);
  });

  test("text outside the markers survives a new run", () => {
    const out = buildDocs(withPage("fake.md", (t) => `${t.replace("- One.\n", "- Kept.\n").replace("# Fake data", "# Old")}\nafter\n`));
    expect(out.pages.get("fake.md")).toContain("- Kept.");
    expect(out.pages.get("fake.md")).toEndWith("\nafter\n");
    expect(out.pages.get("fake.md")).toContain("# Fake data");
  });

  test.each([
    ["a missing page", () => ({ ...fresh(), pages: new Map([...fresh().pages].filter(([n]) => n !== "fake.md")) }), "docs/sources/fake.md is missing: run `bun run docs`"],
    ["a stale page", () => withPage("fake.md", (t) => t.replace("# Fake data", "# Old")), "docs/sources/fake.md is stale: run `bun run docs`"],
    ["a stale index", () => withPage("README.md", (t) => t.replace("Fake figures.", "Old.")), "docs/sources/README.md is stale"],
    ["a stale README", () => ({ ...fresh(), readme: README }), "README.md is stale"],
    ["an unwritten page", () => withPage("fake.md", (t) => t.replace(HANDWRITTEN, SCAFFOLD)), "docs/sources/fake.md: write the handwritten part"],
    ["a page for a source that is gone", () => ({ ...fresh(), pages: new Map(fresh().pages).set("gone.md", "x") }), "docs/sources/gone.md has no source: delete it"],
    ["broken markers", () => withPage("fake.md", (t) => t.replace("<!-- about:end -->", "")), "docs/sources/fake.md: markers"],
  ])("%s", (_name, make, expected) => {
    expect(docProblems(make()).join("\n")).toContain(expected);
  });

  test("a page with broken markers is reported and keeps its text", () => {
    const broken = withPage("fake.md", (t) => t.replace("<!-- about:end -->", ""));
    const docs = buildDocs(broken);
    expect(docs.broken.join()).toContain("fake.md");
    expect(docs.pages.get("fake.md")).toBe(broken.pages.get("fake.md") as string);
  });
});
