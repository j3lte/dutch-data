# Scope

`dutch-data` gives LLM agents read-only access to Dutch public data: tools that query official government APIs,
and skills that tell the agent which tool answers which question. It is curated. Ideas are welcome, and each one is
judged against the bar below. Issues track changes to the tools, skills and server. Questions go to
[GitHub Discussions](https://github.com/j3lte/dutch-data/discussions).

## What the project is

- **Official sources.** Data published by a Dutch public body (CBS, Politie, Rechtspraak, Tweede Kamer, ministries,
  provinces, municipalities, agencies) through mostly documented, stable APIs.
  - An undocumented API that the public body runs for its own apps is allowed as experimental (the code says so, a
    live test watches it).
  - Not scraping.
  - Two exceptions, by the maintainer's choice. The first: `dutch_data_map` links to boundary files that a volunteer project
    (cartomap) makes from CBS's official region boundaries. It returns URLs only, never the files, and every result
    says who made them and names the official PDOK route.
  - The second: `raad` reads council documents from OpenBesluitvorming, the successor of Open Raadsinformatie, run by a
    private party (Ontola). The documents are official records that gemeenten, provincies and waterschappen publish in
    their own council information systems; OpenBesluitvorming collects them behind one documented API. CC0 covers the
    metadata and the extracted text, the documents remain the public body's. Every result names the operator, and
    `raad_document` links to the official version when the source gives its address.
- **Read-only and public.** Tools only read. No tool writes, submits or changes data upstream, and none exposes
  arbitrary SQL. A hosted server may keep a result as a CSV file in its temporary folder for 15 minutes, for the user who asked.
- **No keys by default.** The built-in sources work without a key, except `dso` (Omgevingswet) and `kadaster` (BAG
  history), which need free API keys. An API that needs a key gets its own source and skill, with its own key setting, never a key parameter on a
  generic tool.
- **Answers that cite.** Every result carries the id the answer can be checked against (table id, ECLI, document id,
  URL), and outputs stay small enough for a context window; a larger table can go to the user as a file instead, on a
  server with download links.
- **One bundle, three ways to run it:** Claude Code plugin, npm package (stdio MCP and CLI), self-hosted HTTP server.

## The bar

An idea or feedback issue stays open only if it clears **both** parts:

1. **Observed failure.** It describes something that went wrong: the tool call or session (what you asked, which
   tool ran with which input, what came back), and what you expected. A hypothetical improvement ("it would be
   better if...") does not clear this part.
2. **Fits the project.** It matches the list above, it is not a past rejection, and it is not a setting or a branch
   that suits one deployment or one workflow. Those belong in your own `AGENTS.md` / `CLAUDE.md`, your MCP client's
   configuration, or a fork.

Size is irrelevant: a one-line fix and a rewrite face the same bar. Reactions and +1 comments do not count towards it.

## By kind of issue

- **Bugs** (a tool errors, returns a wrong or misleading answer, a skill sends the agent to the wrong tool, the
  server or CLI misbehaves): always in scope. A figure that is wrong in the upstream data itself is the provider's
  to fix; report it to them, and here only if a tool should warn about it.
- **Changes to an existing tool or skill**: the bar above.
- **New data sources**: in scope when the API meets every point in
  [New sources](#new-sources). External contributors open a "New data source" issue first; their source starts only
  after that issue is accepted. The maintainer may start a source directly.

## New sources

A new source needs all of these:

1. A Dutch public body publishes it, or it is the official channel for public-sector data (for example PDOK).
2. Mostly documented, stable APIs. Experimental is allowed. Not scraping of web pages.
3. A licence or terms that allow reuse (open data licence, CC0, CC-BY or equivalent).
4. Questions it answers that no existing tool answers today, with at least three real examples.
5. A key, if any, that anyone can get for free. A keyed API becomes its own source and skill, with its own key
   setting; no generic tool takes a key.

## Unclear issues

An issue that can't be judged against the bar gets one round of questions and the `needs-info` label. With no reply
from the reporter in 14 days, it is closed. Rejections close as "not planned".
