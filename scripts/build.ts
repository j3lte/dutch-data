/**
 * Build dist/dutch-data.js: one ESM file for Node (runs on Bun too), `bun:sqlite` left as a bare external import
 * that only executes on the Bun path. Plus dist/pdf.js, the built-in PDF reader (unpdf/pdf.js, ~1.4 MB), imported by
 * the main bundle only when a PDF is read without pdftotext, and its third-party licences.
 * Deterministic (CI diffs dist/). Then smoke-tests the bundle on node and bun.
 *   bun run build            build + smoke
 *   bun run build --no-smoke build only
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bunPlatformLeaks, type BuildMeta } from "./bundle-guards.ts";

const root = join(import.meta.dirname, "..");
const outFile = join(root, "dist", "dutch-data.js");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
const SHEBANG = "#!/usr/bin/env node\n";

async function build(): Promise<void> {
  const result = await Bun.build({
    entrypoints: [join(root, "src", "main.ts")],
    target: "node",
    format: "esm",
    minify: true,
    splitting: false,
    sourcemap: "none",
    external: ["bun:sqlite"],
    outdir: join(root, "dist"),
    naming: "dutch-data.js",
    define: {
      __VERSION__: JSON.stringify(pkg.version),
      __PDF_MODULE__: JSON.stringify("./pdf.js"),
      // @effect/platform-node's internal/http.js passes `typeof __filename === "string" ? __filename : import.meta.url`
      // to createRequire. Left alone, Bun shims __filename with the absolute path of that file on the build machine,
      // which makes dist/ differ per checkout and ships the builder's directory. undefined selects import.meta.url.
      __filename: "undefined",
    },
    metafile: true,
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("build failed");
  }
  if (result.outputs.length !== 1) {
    throw new Error(`expected one output file, got ${result.outputs.map((o) => o.path).join(", ")}`);
  }

  // @effect/platform-bun stays behind the dynamic import() of src/runtime/bun.ts: Node never evaluates it
  const leaks = result.metafile ? bunPlatformLeaks(result.metafile as BuildMeta) : ["no metafile from Bun.build"];
  if (leaks.length) throw new Error(`@effect/platform-bun on the Node path:\n  ${leaks.join("\n  ")}`);

  let code = readFileSync(outFile, "utf8");
  // Bun may carry a shebang of its own; normalise to exactly one node shebang
  code = code.replace(/^#!.*\n/, "");
  code = SHEBANG + code;
  // Not chmod +x: the release workflow commits dist/ through the GitHub API (signed commits, no git credentials),
  // which refuses executable files. Nothing runs the file directly: npm makes `bin` targets executable on install,
  // and the plugin and the Docker image start it with bun.
  writeFileSync(outFile, code);

  // bun:sqlite must stay a dynamic import(): a static import is hoisted into the bundle and breaks loading under
  // Node. node:sqlite must not appear as a literal at all: older Bun (1.2.x, 1.3.0) resolves a literal import("node:sqlite")
  // at load time and refuses to start (src/db/node.ts builds the specifier at runtime).
  for (const mod of ["bun:sqlite", "node:sqlite"]) {
    if (new RegExp(`from\\s*["']${mod}["']`).test(code) || new RegExp(`import\\s*["']${mod}["']`).test(code))
      throw new Error(`${mod} became a static import: keep it behind the dynamic import() in src/db/`);
  }
  if (!/import\(\s*["']bun:sqlite["']\s*\)/.test(code)) throw new Error(`dynamic import("bun:sqlite") missing from the bundle`);
  if (/import\(\s*["']node:sqlite["']\s*\)/.test(code))
    throw new Error(`literal import("node:sqlite") in the bundle: old Bun versions fail to load it (see src/db/node.ts)`);
  // a build-machine path makes dist/ differ per checkout (CI checks dist/ is up to date) and leaks the directory
  if (code.includes(root)) throw new Error(`dist/dutch-data.js contains the build directory ${root}: find what inlines it`);
  // the PDF reader must stay out of the main bundle (it is ~3x its size)
  if (code.includes("getDocumentProxy") || code.includes("AnnotationEditorParamsType"))
    throw new Error("pdf.js ended up in dutch-data.js: import ./pdf-js.ts only through loadPdfJs() in src/sources/tk/files.ts");
  const kb = Math.round(Buffer.byteLength(code) / 1024);
  console.error(`built ${outFile} (${kb} KB, v${pkg.version})`);
  await buildPdfReader();
}

const PDF_OUT = join(root, "dist", "pdf.js");
const PDF_LICENSES = join(root, "dist", "pdf.js.LICENSES.txt");

/** dist/pdf.js from src/sources/tk/pdf-js.ts, with the licences of everything it bundles. */
async function buildPdfReader(): Promise<void> {
  const result = await Bun.build({
    entrypoints: [join(root, "src", "sources", "tk", "pdf-js.ts")],
    target: "node",
    format: "esm",
    minify: true,
    splitting: false,
    sourcemap: "none",
    outdir: join(root, "dist"),
    naming: "pdf.js",
    banner: "// Built-in PDF reader for dutch-data: unpdf (MIT) + Mozilla pdf.js (Apache-2.0). Licences: pdf.js.LICENSES.txt",
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("pdf.js build failed");
  }
  if (result.outputs.length !== 1) throw new Error(`pdf.js: expected one output file, got ${result.outputs.length}`);

  const unpdf = join(root, "node_modules", "unpdf");
  const unpdfVersion = (JSON.parse(readFileSync(join(unpdf, "package.json"), "utf8")) as { version: string }).version;
  const parts = [`dist/pdf.js bundles unpdf ${unpdfVersion} and the code it ships. Their licences follow.\n`];
  parts.push(`==== unpdf ====\n${readFileSync(join(unpdf, "LICENSE"), "utf8").trim()}\n`);
  const dir = join(unpdf, "dist", "licenses");
  for (const f of readdirSync(dir).sort()) parts.push(`==== ${f.replace(/^LICENSE_/, "")} ====\n${readFileSync(join(dir, f), "utf8").trim()}\n`);
  writeFileSync(PDF_LICENSES, parts.join("\n"));
  const kb = Math.round(Buffer.byteLength(readFileSync(PDF_OUT)) / 1024);
  console.error(`built ${PDF_OUT} (${kb} KB)`);
}

function smoke(): void {
  for (const runtime of ["node", "bun"]) {
    const r = spawnSync("node", [join(root, "test", "smoke.mjs"), runtime], { stdio: "inherit" });
    if (r.status !== 0) throw new Error(`smoke test failed on ${runtime}`);
  }
}

await build();
if (!process.argv.includes("--no-smoke")) smoke();
