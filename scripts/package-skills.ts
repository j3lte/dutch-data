/**
 * Zip each skills/<name>/ to out/skills/<name>.zip for claude.ai upload. The skill folder is the zip root entry
 * (<name>/SKILL.md, <name>/references/…), which is the layout claude.ai expects. Uses the `zip` CLI.
 *   bun run package:skills
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const skillsDir = join(root, "skills");
const outDir = join(root, "out", "skills");

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const names = readdirSync(skillsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith("_") && !d.name.startsWith("."))
  .map((d) => d.name)
  .sort();

for (const name of names) {
  if (!existsSync(join(skillsDir, name, "SKILL.md"))) {
    console.error(`skip ${name}: no SKILL.md`);
    continue;
  }
  const zip = join(outDir, `${name}.zip`);
  // -X: no extra file attributes, -D: no directory entries → reproducible archives
  const r = spawnSync("zip", ["-r", "-q", "-X", "-D", zip, name, "-x", "*.DS_Store"], { cwd: skillsDir, stdio: "inherit" });
  if (r.error || r.status !== 0) {
    console.error(`zip failed for ${name}${r.error ? `: ${r.error.message}` : ""}`);
    process.exit(1);
  }
  console.error(`packaged ${zip}`);
}
