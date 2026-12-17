# @j3lte/dutch-data

## 0.2.0

### Minor Changes

- [#2](https://github.com/j3lte/dutch-data/pull/2) [`0fd2675`](https://github.com/j3lte/dutch-data/commit/0fd2675cd8e5f42cfa5b30f69b5df401497a5513) Thanks [@j3lte](https://github.com/j3lte)! - New `tk_video` tool: watch and clip links for Tweede Kamer debates on Debat Direct. Give an activiteit number
  (`2026A00692`) and get the Debat Direct page and an HLS URL per debate segment (plays in VLC or Safari, downloads with
  yt-dlp or ffmpeg); `speaker` adds clips of one person's turns, and without an activity it lists a day's filmed
  debates. `tk_transcript` gets `video: true`: every speech gets a link that jumps to it on Debat Direct and an HLS clip
  of exactly that speech. Debat Direct's API is undocumented, so this is experimental. Each video result links the
  Tweede Kamer's licence terms for the footage.

## 0.1.0

### Minor Changes

- Initial release. Dutch public data for LLM agents from CBS StatLine, Politie, Tweede Kamer, Rechtspraak and
  data.overheid.nl, shipped three ways: a Claude Code plugin (skills plus a bundled stdio MCP server), the npm package
  `@j3lte/dutch-data` (CLI and stdio MCP server for other MCP clients) and a self-hostable Streamable HTTP MCP server
  (Docker image `ghcr.io/j3lte/dutch-data`).
