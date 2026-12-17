# Changesets

This folder holds [changesets](https://changesets.dev): one small Markdown file per user-facing change, saying how
the version should bump and what goes into the changelog.

```sh
bun run changeset            # pick patch / minor / major, write the summary
bun run changeset --empty    # a PR that changes src/ or skills/ but nothing users notice (refactor, tests)
bunx changeset status        # what the next release would contain
```

Write the summary for users of the plugin, the npm package and the Docker image: what changed for them, not how.
It ends up verbatim in `CHANGELOG.md` and in the GitHub release.

On every push to `main` the release workflow (`.github/workflows/release.yml`) collects the pending changesets into a
"Version packages" PR. `bun run version` in that PR bumps `package.json`, `.claude-plugin/plugin.json` and
`.claude-plugin/marketplace.json`, writes `CHANGELOG.md` and rebuilds `dist/`. Merging the PR publishes to npm, then
creates the GitHub release (with the skill zips) and pushes the Docker image. See
[docs/releasing.md](../docs/releasing.md).

CI fails a pull request that changes `src/`, `dist/`, `skills/`, `.claude-plugin/`, `.mcp.json` or the `Dockerfile`
without adding a changeset (`changedFilePatterns` in `config.json`).
