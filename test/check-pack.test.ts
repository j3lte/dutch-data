import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatBytes, PACK_FILES, packProblems, parsePackOutput, type PackReport } from "../scripts/check-pack.ts";
import { sources } from "../src/app/registry.ts";
import { dataSources } from "../scripts/docs/pages.ts";

function report(paths: readonly string[], size = 500_000): PackReport {
  return { filename: "pkg-1.0.0.tgz", size, unpackedSize: size * 3, files: paths.map((path) => ({ path, size: 100 })) };
}

describe("packProblems", () => {
  const allowed = ["LICENSE", "dist/a.js", "package.json"];

  test.each([
    ["exact match", ["LICENSE", "dist/a.js", "package.json"], 900_000, []],
    ["order does not matter", ["package.json", "LICENSE", "dist/a.js"], 900_000, []],
    ["at the budget", ["LICENSE", "dist/a.js", "package.json"], 1_000_000, []],
    ["missing file", ["LICENSE", "package.json"], 900_000, ["missing from the package: dist/a.js"]],
    [
      "unexpected file",
      ["LICENSE", "dist/a.js", "dist/a.js.map", "package.json"],
      900_000,
      ["not on the allowlist: dist/a.js.map"],
    ],
    ["over budget", ["LICENSE", "dist/a.js", "package.json"], 1_000_001, ["tarball is 1.00 MB, over the 1.00 MB budget"]],
    [
      "everything wrong at once",
      ["LICENSE", "src/main.ts"],
      2_500_000,
      [
        "missing from the package: dist/a.js",
        "missing from the package: package.json",
        "not on the allowlist: src/main.ts",
        "tarball is 2.50 MB, over the 1.00 MB budget",
      ],
    ],
  ] as const)("%s", (_label, paths, size, expected) => {
    expect(packProblems(report(paths, size), allowed, 1_000_000)).toEqual([...expected]);
  });

  test("the allowlist ships the bundle, the PDF reader with its licences, and the changelog", () => {
    expect(PACK_FILES).toContain("dist/dutch-data.js");
    expect(PACK_FILES).toContain("dist/pdf.js");
    expect(PACK_FILES).toContain("dist/pdf.js.LICENSES.txt");
    expect(PACK_FILES).toContain("CHANGELOG.md");
    expect(PACK_FILES.some((p) => p.startsWith("src/") || p.startsWith("test/"))).toBe(false);
  });
});

describe("PACK_FILES and the docs", () => {
  const root = join(import.meta.dirname, "..");
  const onDisk = [...new Bun.Glob("docs/**/*").scanSync({ cwd: root })].toSorted();
  const isPicture = (path: string) => path.startsWith("docs/assets/");

  test("every page under docs/ ships, so an installed package can read them; each is named", () => {
    expect(PACK_FILES.filter((p) => p.startsWith("docs/") && !isPicture(p)).toSorted()).toEqual(onDisk.filter((p) => !isPicture(p)));
  });

  test("of the pictures exactly those ship that a page in the package shows", () => {
    const pages = PACK_FILES.filter((p) => p.startsWith("docs/") && p.endsWith(".md")).map((p) => readFileSync(join(root, p), "utf8")).join("\n");
    const shown = [...pages.matchAll(/["(](?:\.\.\/)?(assets\/[\w-]+\.svg)/g)].map((m) => `docs/${m[1]}`);
    expect(shown.length).toBeGreaterThan(0);
    expect(PACK_FILES.filter(isPicture).toSorted()).toEqual([...new Set(shown)].toSorted());
  });

  test("a new source's page is on the list without an edit here", () => {
    for (const s of dataSources(sources)) expect(PACK_FILES).toContain(`docs/sources/${s.id}.md`);
    expect(PACK_FILES).toContain("docs/sources/map.md");
    expect(PACK_FILES).toContain("docs/sources/README.md");
  });
});

describe("parsePackOutput", () => {
  const entry = {
    id: "@j3lte/dutch-data@0.1.0",
    filename: "j3lte-dutch-data-0.1.0.tgz",
    size: 739_072,
    unpackedSize: 2_341_889,
    files: [{ path: "package.json", size: 1882, mode: 420 }],
  };

  test("reads the single package entry", () => {
    const r = parsePackOutput(JSON.stringify([entry]));
    expect(r.filename).toBe("j3lte-dutch-data-0.1.0.tgz");
    expect(r.size).toBe(739_072);
    expect(r.files.map((f) => f.path)).toEqual(["package.json"]);
  });

  test.each([
    ["not an array", JSON.stringify(entry), "expected one package"],
    ["no packages", "[]", "expected one package"],
    ["two packages", JSON.stringify([entry, entry]), "expected one package"],
    ["no files", JSON.stringify([{ ...entry, files: undefined }]), "unexpected npm pack"],
    ["file without size", JSON.stringify([{ ...entry, files: [{ path: "x" }] }]), "unexpected npm pack"],
  ])("rejects %s", (_label, stdout, message) => {
    expect(() => parsePackOutput(stdout)).toThrow(message);
  });

  test("rejects output that is not JSON", () => {
    expect(() => parsePackOutput("npm notice ...")).toThrow();
  });
});

describe("formatBytes", () => {
  test.each([
    [0, "0.0 kB"],
    [1071, "1.1 kB"],
    [739_072, "739.1 kB"],
    [1_000_000, "1.00 MB"],
    [1_395_226, "1.40 MB"],
  ])("%d → %s", (n, s) => {
    expect(formatBytes(n)).toBe(s);
  });
});
