/**
 * Writes the diagrams of the README and docs as SVG, each in a light and a dark variant
 * (docs/assets/<name>-light.svg and -dark.svg). GitHub picks one through <picture> and prefers-color-scheme.
 *   bun run docs:diagrams [--check]
 * `--check` fails when a file on disk differs from what this script writes.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const outDir = join(import.meta.dirname, "..", "docs", "assets");

interface Theme {
  name: "light" | "dark";
  text: string;
  muted: string;
  line: string;
  fill: string;
  frame: string;
  accent: string;
  accentFill: string;
  bad: string;
  badFill: string;
  bg: string;
}

const THEMES: readonly Theme[] = [
  {
    name: "light",
    text: "#13233a",
    muted: "#52647c",
    line: "#3b6ea5",
    fill: "#eef3f8",
    frame: "#9db4cf",
    accent: "#d95f0a",
    accentFill: "#fdeedd",
    bad: "#b3261e",
    badFill: "#fbe9e7",
    bg: "#ffffff",
  },
  {
    name: "dark",
    text: "#e8eef6",
    muted: "#9fb0c6",
    line: "#6c9bd1",
    fill: "#16243a",
    frame: "#3b5f8a",
    accent: "#ff8a3d",
    accentFill: "#33200f",
    bad: "#ff8a80",
    badFill: "#3a1614",
    bg: "#0d1117",
  },
];

const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

type Kind = "plain" | "accent" | "bad" | "ghost";
type Point = readonly [number, number];

interface BoxOptions {
  kind?: Kind;
  mono?: boolean;
  /** Draw a diamond-less decision: a box with a dashed border. */
  dashed?: boolean;
  align?: "middle" | "start";
}

interface ArrowOptions {
  label?: string;
  /** Where the label sits: its centre. Default: the middle of the first segment, 6 px above. */
  at?: Point;
  kind?: Kind;
  dashed?: boolean;
  anchor?: "start" | "middle" | "end";
}

function esc(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const NARROW = new Set("iljtfrI.,:;'|!()[]/ -");
const WIDE = new Set("mwMW@%");

/** Rough width of `s` in px: the font depends on the reader's system, so this is on the wide side of Helvetica. */
function textWidth(s: string, size: number, mono: boolean): number {
  let em = 0;
  for (const ch of s) {
    if (mono) em += 0.61;
    else if (NARROW.has(ch)) em += 0.33;
    else if (WIDE.has(ch)) em += 0.88;
    else em += ch >= "A" && ch <= "Z" ? 0.72 : 0.57;
  }
  return em * size;
}

/** Fails the run when text does not fit: a list that grew (one more source) otherwise spills out of its box unseen. */
function mustFit(what: string, needed: number, room: number): void {
  if (needed > room) throw new Error(`diagram: "${what}" needs ${Math.ceil(needed)} px, its box has ${room}: make the box bigger or the text shorter`);
}

/** One drawing surface for one theme. Every method appends SVG and returns nothing. */
class Canvas {
  private readonly parts: string[] = [];
  constructor(
    private readonly t: Theme,
    private readonly w: number,
    private readonly h: number,
    private readonly title: string,
    private readonly desc: string,
  ) {}

  private stroke(kind: Kind): string {
    if (kind === "accent") return this.t.accent;
    if (kind === "bad") return this.t.bad;
    if (kind === "ghost") return this.t.frame;
    return this.t.line;
  }

  private fillOf(kind: Kind): string {
    if (kind === "accent") return this.t.accentFill;
    if (kind === "bad") return this.t.badFill;
    if (kind === "ghost") return "none";
    return this.t.fill;
  }

  /** A box with a bold first line and smaller lines under it, centred as a block. */
  box(x: number, y: number, w: number, h: number, title: string, lines: readonly string[] = [], o: BoxOptions = {}): void {
    const kind = o.kind ?? "plain";
    const dash = o.dashed === true || kind === "ghost" ? ' stroke-dasharray="5 4"' : "";
    this.parts.push(
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="${this.fillOf(kind)}" stroke="${this.stroke(kind)}" stroke-width="1.5"${dash}/>`,
    );
    const lineH = 16;
    const block = 16 + lines.length * lineH;
    mustFit(`${title} (height)`, block, h - 12);
    mustFit(title, textWidth(title, 14, o.mono === true), w - 10);
    for (const line of lines) mustFit(line, textWidth(line, 12, false), w - 10);
    const top = y + (h - block) / 2 + 13;
    const anchor = o.align === "start" ? "start" : "middle";
    const tx = o.align === "start" ? x + 14 : x + w / 2;
    const family = o.mono === true ? MONO : SANS;
    this.parts.push(
      `<text x="${tx}" y="${top}" text-anchor="${anchor}" font-family="${family}" font-size="14" font-weight="600" fill="${this.t.text}">${esc(title)}</text>`,
    );
    lines.forEach((line, i) => {
      this.parts.push(
        `<text x="${tx}" y="${top + 4 + (i + 1) * lineH}" text-anchor="${anchor}" font-family="${SANS}" font-size="12" fill="${this.t.muted}">${esc(line)}</text>`,
      );
    });
  }

  /** A box with a bold title and a list under it in columns, read top to bottom. The height follows the list. */
  listBox(x: number, y: number, w: number, title: string, items: readonly string[], columns: number): void {
    const rows = Math.ceil(items.length / columns);
    const h = 52 + rows * 18;
    mustFit(`${title} (height)`, y + h, this.h - 12);
    this.parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="${this.t.fill}" stroke="${this.t.line}" stroke-width="1.5"/>`);
    this.parts.push(
      `<text x="${x + w / 2}" y="${y + 26}" text-anchor="middle" font-family="${SANS}" font-size="14" font-weight="600" fill="${this.t.text}">${esc(title)}</text>`,
    );
    const columnW = (w - 28) / columns;
    items.forEach((item, i) => {
      mustFit(item, textWidth(item, 12, false), columnW - 6);
      const tx = x + 18 + Math.floor(i / rows) * columnW;
      this.parts.push(`<text x="${tx}" y="${y + 50 + (i % rows) * 18}" font-family="${SANS}" font-size="12" fill="${this.t.muted}">${esc(item)}</text>`);
    });
  }

  /** A dashed frame with a label on its top edge. */
  frame(x: number, y: number, w: number, h: number, label: string): void {
    this.parts.push(
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="none" stroke="${this.t.frame}" stroke-width="1.5" stroke-dasharray="6 5"/>`,
    );
    const lw = label.length * 7.6 + 20;
    this.parts.push(`<rect x="${x + 16}" y="${y - 11}" width="${lw}" height="22" rx="4" fill="${this.t.bg}"/>`);
    this.parts.push(
      `<text x="${x + 26}" y="${y + 5}" font-family="${MONO}" font-size="13" font-weight="700" fill="${this.t.text}">${esc(label)}</text>`,
    );
  }

  arrow(points: readonly Point[], o: ArrowOptions = {}): void {
    const kind = o.kind ?? "plain";
    const colour = this.stroke(kind);
    const dash = o.dashed === true ? ' stroke-dasharray="5 4"' : "";
    const d = points.map((p) => `${p[0]},${p[1]}`).join(" ");
    this.parts.push(
      `<polyline points="${d}" fill="none" stroke="${colour}" stroke-width="1.5" stroke-linejoin="round"${dash} marker-end="url(#arrow-${kind})"/>`,
    );
    if (o.label === undefined) return;
    const a = points[0]!;
    const b = points[1]!;
    const at = o.at ?? [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 - 7];
    this.label(at[0], at[1], o.label, { kind, anchor: o.anchor ?? "middle" });
  }

  /** Small text on the page background, so a line under it does not cut through the letters. */
  label(x: number, y: number, text: string, o: { kind?: Kind; anchor?: "start" | "middle" | "end"; mono?: boolean; plain?: boolean } = {}): void {
    const kind = o.kind ?? "plain";
    const colour = kind === "plain" || kind === "ghost" ? this.t.muted : this.stroke(kind);
    const anchor = o.anchor ?? "middle";
    const family = o.mono === true ? MONO : SANS;
    const outline = o.plain === true ? "" : ` stroke="${this.t.bg}" stroke-width="4" paint-order="stroke" stroke-linejoin="round"`;
    this.parts.push(
      `<text x="${x}" y="${y}" text-anchor="${anchor}" font-family="${family}" font-size="12" fill="${colour}"${outline}>${esc(text)}</text>`,
    );
  }

  heading(x: number, y: number, text: string): void {
    this.parts.push(
      `<text x="${x}" y="${y}" font-family="${SANS}" font-size="12" font-weight="600" letter-spacing="0.6" fill="${this.t.muted}">${esc(text.toUpperCase())}</text>`,
    );
  }

  svg(): string {
    const markers = (["plain", "accent", "bad", "ghost"] as const)
      .map(
        (k) =>
          `<marker id="arrow-${k}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="${this.stroke(k)}"/></marker>`,
      )
      .join("");
    return [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${this.w} ${this.h}" width="${this.w}" height="${this.h}" role="img" aria-labelledby="t d">`,
      `<title id="t">${esc(this.title)}</title>`,
      `<desc id="d">${esc(this.desc)}</desc>`,
      `<defs>${markers}</defs>`,
      `<rect width="${this.w}" height="${this.h}" rx="12" fill="${this.t.bg}"/>`,
      ...this.parts,
      "</svg>",
      "",
    ].join("\n");
  }
}

interface Diagram {
  name: string;
  width: number;
  height: number;
  title: string;
  desc: string;
  draw: (c: Canvas) => void;
}

const PUBLIC_SOURCES = [
  "CBS StatLine",
  "Politie",
  "Tweede Kamer",
  "Rechtspraak",
  "wetten.overheid.nl",
  "Rijkswaterstaat",
  "NDW",
  "RDW",
  "PDOK",
  "Luchtmeetnet",
  "KNMI",
  "TenderNed",
  "Officiële bekendmakingen",
  "Raadsinformatie",
  "Algoritmeregister",
  "Rijksfinanciën",
  "Woo documents",
  "DUO",
  "RIVM",
  "Kiesraad",
  "Rijksmonumenten",
  "Overheidsorganisaties",
  "Geneesmiddelen (CBG)",
  "Omgevingswet",
  "Kadaster (BAG history)",
  "BRO (ondergrond)",
  "data.overheid.nl",
];

const overview: Diagram = {
  name: "overview",
  width: 1200,
  height: 380,
  title: "How dutch-data is used",
  desc: `Four kinds of clients reach the same tools: Claude Code through the plugin and other MCP clients over stdio, web clients over HTTP, and a person through the CLI. Every tool call goes through the cache to the official APIs of ${PUBLIC_SOURCES.length} Dutch public sources.`,
  draw(c) {
    c.heading(20, 28, "Who calls");
    c.box(20, 44, 230, 64, "Claude Code", ["plugin: skills + MCP server"]);
    c.box(20, 128, 230, 64, "Desktop and CLI clients", ["Claude Desktop, Cursor,", "Codex, Gemini CLI"]);
    c.box(20, 212, 230, 64, "Web and remote clients", ["claude.ai, ChatGPT, xAI API"]);
    c.box(20, 296, 230, 64, "A terminal", ["you, or an agent's shell"]);

    c.frame(330, 44, 420, 316, "dutch-data");
    c.box(350, 86, 150, 106, "mcp", ["stdio server"], { mono: true });
    c.box(350, 212, 150, 64, "serve", ["HTTP server"], { mono: true });
    c.box(350, 296, 150, 48, "<source> <cmd>", [], { mono: true });
    c.box(570, 86, 160, 106, "Tools", ["one definition each:", "input check, format,", "deadline over MCP"], { kind: "accent" });
    c.box(570, 252, 160, 92, "Cache", ["one SQLite file", "per source"]);

    c.arrow([[250, 76], [290, 76], [290, 118], [350, 118]]);
    c.arrow([[250, 160], [350, 160]], { label: "stdio", at: [300, 152] });
    c.arrow([[250, 244], [350, 244]], { label: "HTTP", at: [300, 236] });
    c.arrow([[250, 328], [350, 328]], { label: "CLI", at: [300, 320] });
    c.arrow([[500, 139], [570, 139]], { kind: "accent" });
    c.arrow([[500, 244], [535, 244], [535, 160], [570, 160]], { kind: "accent" });
    c.arrow([[500, 320], [548, 320], [548, 176], [570, 176]], { kind: "accent" });
    c.arrow([[650, 192], [650, 252]], { label: "read, store", at: [656, 226], anchor: "start" });

    c.heading(830, 28, "Official APIs");
    c.listBox(830, 44, 350, `${PUBLIC_SOURCES.length} public sources`, PUBLIC_SOURCES, 2);
    c.arrow([[730, 139], [830, 139]], { label: "HTTPS,", at: [780, 124] });
    c.label(780, 160, "read-only");
  },
};

const toolCall: Diagram = {
  name: "tool-call",
  width: 1040,
  height: 360,
  title: "What happens on a tool call",
  desc: "A tool call answers from the cache when the stored copy is fresh. Otherwise it calls the source and stores the answer. When the source fails, or is cut off after 5 failures in 60 seconds, the call answers from the newest stored copy if that is recent enough, with a stale note. Without such a copy the result is an error.",
  draw(c) {
    c.box(20, 52, 150, 76, "Tool call", ["60 s deadline,", "180 s for slow tools"]);
    c.box(210, 60, 170, 60, "Fresh copy in cache?", [], { dashed: true });
    c.box(450, 60, 170, 60, "Source cut off?", ["5 failures in 60 s"], { dashed: true });
    c.box(690, 60, 150, 60, "Call the source", ["retries with backoff"]);
    c.box(900, 60, 120, 60, "Answer", ["stored in cache"], { kind: "accent" });

    c.arrow([[170, 90], [210, 90]]);
    c.arrow([[380, 90], [450, 90]], { label: "no", at: [415, 82] });
    c.arrow([[620, 90], [690, 90]], { label: "no", at: [655, 82] });
    c.arrow([[840, 90], [900, 90]], { label: "ok", at: [870, 82], kind: "accent" });
    c.arrow([[295, 60], [295, 24], [960, 24], [960, 60]], { label: "yes: no request to the source", at: [628, 18], kind: "accent" });

    c.box(450, 200, 170, 60, "Stored copy", ["recent enough?"], { dashed: true });
    c.box(690, 200, 150, 60, "Stale answer", ["with a note: age, cause"], { kind: "accent" });
    c.box(690, 284, 150, 56, "Error result", ["isError: true"], { kind: "bad" });

    c.arrow([[535, 120], [535, 200]], { label: "yes, for 30 s", at: [527, 164], anchor: "end", kind: "bad" });
    c.arrow([[765, 120], [765, 160], [580, 160], [580, 200]], { label: "fails: network, timeout, 5xx, 429", at: [770, 152], anchor: "start", kind: "bad" });
    c.arrow([[620, 230], [690, 230]], { label: "yes", at: [655, 222], kind: "accent" });
    c.arrow([[535, 260], [535, 312], [690, 312]], { label: "no", at: [612, 304], kind: "bad" });

    c.heading(20, 214, "Recent enough");
    c.label(20, 236, "1 hour: live data, anything about people", { anchor: "start", plain: true });
    c.label(20, 256, "24 hours: searches and listings", { anchor: "start", plain: true });
    c.label(20, 276, "30 days: statistics, documents, rulings", { anchor: "start", plain: true });
    c.label(20, 304, "A 4xx never falls back.", { anchor: "start", plain: true });
  },
};

const httpRequest: Diagram = {
  name: "http-request",
  width: 1040,
  height: 250,
  title: "The checks on a request to the HTTP server",
  desc: "A request passes a TLS proxy, then the server checks the path, the Origin header, the bearer token, the rate limit and the body size, in that order. Each check that fails answers with its own status code. Only then does the request reach the MCP server and the tools.",
  draw(c) {
    c.box(20, 50, 110, 64, "Client", []);
    c.box(170, 50, 110, 64, "TLS proxy", ["no buffering"], { kind: "ghost" });
    c.frame(320, 26, 700, 206, "dutch-data serve");
    c.box(340, 50, 96, 64, "Path", ["MCP_PATH"], { dashed: true });
    c.box(456, 50, 96, 64, "Origin", ["if sent"], { dashed: true });
    c.box(572, 50, 96, 64, "Token", ["AUTH_TOKEN"], { dashed: true });
    c.box(688, 50, 96, 64, "Rate limit", ["per client IP"], { dashed: true });
    c.box(804, 50, 80, 64, "Body", ["4 MiB"], { dashed: true });
    c.box(908, 50, 96, 64, "MCP", ["tools"], { kind: "accent" });

    c.arrow([[130, 82], [170, 82]]);
    c.arrow([[280, 82], [340, 82]]);
    c.arrow([[436, 82], [456, 82]]);
    c.arrow([[552, 82], [572, 82]]);
    c.arrow([[668, 82], [688, 82]]);
    c.arrow([[784, 82], [804, 82]]);
    c.arrow([[884, 82], [908, 82]], { kind: "accent" });

    const refusals: readonly (readonly [number, string, string])[] = [
      [388, "404", "other path"],
      [504, "403", "not in ALLOWED_ORIGINS"],
      [620, "401", "429 after 10 failures a minute"],
      [736, "429", "with Retry-After"],
      [844, "413", "400: batch over 20"],
    ];
    refusals.forEach(([x, code, why], i) => {
      const y = 150;
      c.arrow([[x, 114], [x, y]], { kind: "bad" });
      c.label(x, y + 18, code, { kind: "bad", mono: true });
      c.label(x, y + 36 + (i % 2) * 18, why);
    });
    c.label(75, 150, "GET /healthz", { mono: true });
    c.label(75, 168, "skips every check");
  },
};

const release: Diagram = {
  name: "release",
  width: 1040,
  height: 312,
  title: "How a release happens",
  desc: "A pull request adds a changeset. On main the release workflow opens the version packages pull request. Merging that pull request runs pack, smoke and docker-smoke; when all three pass, publish sends the tarball to npm, and then the GitHub release and the Docker image follow. Those two also run on a manual dispatch.",
  draw(c) {
    c.heading(20, 28, "You");
    c.box(20, 44, 170, 64, "Pull request", ["with a changeset"]);
    c.box(20, 196, 170, 64, "Review and merge", ["the version PR"], { kind: "accent" });

    c.heading(250, 28, "release.yml on main");
    c.box(250, 44, 170, 64, "version", ["bumps version, changelog,", "rebuilds dist/"], { mono: true });
    c.box(250, 196, 130, 64, "pack", ["checks, tests, build,", "npm pack"], { mono: true });
    c.box(430, 156, 130, 48, "smoke", ["Bun, Node matrix"], { mono: true });
    c.box(430, 228, 130, 48, "docker-smoke", ["image, /healthz"], { mono: true });
    c.box(620, 196, 130, 64, "publish", ["npm,", "with provenance"], { mono: true, kind: "accent" });
    c.box(850, 156, 170, 48, "github-release", ["tag, notes, skill zips"], { mono: true });
    c.box(850, 228, 170, 48, "docker", ["GHCR, amd64 + arm64"], { mono: true });

    c.arrow([[190, 76], [250, 76]], { label: "merge", at: [220, 68] });
    c.arrow([[335, 108], [335, 140], [105, 140], [105, 196]], { label: "opens the version packages PR", at: [220, 134] });
    c.arrow([[190, 228], [250, 228]], { label: "merge", at: [220, 220] });
    c.arrow([[380, 216], [405, 216], [405, 180], [430, 180]]);
    c.arrow([[560, 180], [590, 180], [590, 216], [620, 216]]);
    c.arrow([[560, 244], [620, 244]]);
    c.arrow([[360, 196], [360, 132], [685, 132], [685, 196]], { dashed: true, label: "the tarball", at: [522, 126] });
    c.arrow([[105, 260], [105, 294], [410, 294], [410, 262], [430, 262]]);
    c.arrow([[750, 216], [800, 216], [800, 180], [850, 180]], { kind: "accent" });
    c.arrow([[750, 240], [800, 240], [800, 252], [850, 252]], { kind: "accent" });
    c.label(685, 282, "only when all three pass");
    c.label(935, 298, "both also on a manual dispatch");
  },
};

const evals: Diagram = {
  name: "evals",
  width: 1040,
  height: 250,
  title: "Where each eval set stops and what it scores",
  desc: "Every case is one headless claude run. Trigger cases score which skill is loaded, routing cases score the first dutch-data tool, and both stop the run at that first tool call, before any request to a source. Task cases let the tools run and grade the final answer, once with the server alone and once with the skills.",
  draw(c) {
    c.box(20, 70, 150, 64, "Question", ["one claude -p run"]);
    c.box(230, 70, 150, 64, "Skill loaded?", [], { dashed: true });
    c.box(440, 70, 170, 64, "First dutch-data tool", [], { dashed: true });
    c.box(700, 70, 150, 64, "Tools really run", ["live sources"]);
    c.box(900, 70, 120, 64, "Final answer", []);

    c.arrow([[170, 102], [230, 102]]);
    c.arrow([[380, 102], [440, 102]]);
    c.arrow([[610, 102], [700, 102]], { label: "tasks only", at: [655, 94] });
    c.arrow([[850, 102], [900, 102]]);

    c.arrow([[305, 134], [305, 180]], { kind: "accent" });
    c.label(305, 198, "triggers", { kind: "accent", mono: true });
    c.label(305, 216, "right skill, no wrong skill");
    c.arrow([[525, 134], [525, 180]], { kind: "accent" });
    c.label(525, 198, "routing", { kind: "accent", mono: true });
    c.label(525, 216, "an accepted first tool");
    c.arrow([[960, 134], [960, 180]], { kind: "accent" });
    c.label(960, 198, "tasks", { kind: "accent", mono: true });
    c.label(940, 216, "ids, numbers, tools: by code");
    c.label(1020, 234, "arms: mcp (server alone), skill (plugin)", { anchor: "end" });

    c.arrow([[655, 40], [655, 62]], { kind: "bad" });
    c.label(655, 30, "trigger and routing runs are stopped here", { kind: "bad" });
  },
};

const DIAGRAMS: readonly Diagram[] = [overview, toolCall, httpRequest, release, evals];

function render(d: Diagram, t: Theme): string {
  const c = new Canvas(t, d.width, d.height, d.title, d.desc);
  d.draw(c);
  return c.svg();
}

function main(): void {
  const check = process.argv.includes("--check");
  const stale: string[] = [];
  for (const d of DIAGRAMS) {
    for (const t of THEMES) {
      const file = join(outDir, `${d.name}-${t.name}.svg`);
      const svg = render(d, t);
      if (!check) writeFileSync(file, svg);
      else if (!existsSync(file) || readFileSync(file, "utf8") !== svg) stale.push(file);
    }
  }
  if (stale.length > 0) {
    console.error(`diagrams are stale: run \`bun run docs:diagrams\`\n${stale.join("\n")}`);
    process.exit(1);
  }
  console.error(check ? "diagrams are up to date" : `wrote ${DIAGRAMS.length * THEMES.length} diagrams to docs/assets`);
}

main();
