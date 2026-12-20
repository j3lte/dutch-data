# Releasing

Releases run in [`.github/workflows/release.yml`](../.github/workflows/release.yml) with
[Changesets](https://changesets.dev). Nobody edits a version or pushes a tag by hand.

## How a release happens

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/release-dark.svg">
    <img src="assets/release-light.svg" alt="A pull request with a changeset is merged; the version job opens the version packages pull request; merging it runs pack, smoke and docker-smoke, then publish to npm, then the GitHub release and the Docker image" width="100%">
  </picture>
</p>

1. **A PR with a change users notice adds a changeset** (`bun run changeset`).
   - The `changeset` job in `ci.yml` fails a PR that touches `src/`, `dist/`, `skills/`, `.claude-plugin/`,
     `.mcp.json` or the `Dockerfile` without one.
   - `bun run changeset --empty` marks a change that needs no release.
   - The same job fails a changeset over 500 characters or 6 lines (`bun run check:changesets`).
   - A changeset becomes the changelog entry as written, so it says what users get, not how it was built.
2. **On a push to `main` with pending changesets, the `version` job** runs `bun run version` and opens or updates the
   **chore(release): version packages** PR from `changeset-release/main`.
   - `bun run version` runs `changeset version`, then `check-versions --write` for plugin.json and marketplace.json,
     then `bun run build`.
3. **Review that PR:** the version, `CHANGELOG.md` and the rebuilt `dist/`.
   - A PR opened with `GITHUB_TOKEN` starts no workflows on its own.
   - So the `version` job dispatches `ci.yml` on `changeset-release/main` after every update. Its checks show on the PR
     like any other.
   - If they are missing, run **ci** on that branch from the Actions tab.
4. **Merging it starts the publish path:**

   | Job | What it does |
   | --- | --- |
   | `pack` | `check:versions`, typecheck, tests, build with smoke tests on node and bun, `dist/` matches the commit, `check:pack`, then `npm pack` |
   | `smoke` | Runs the packed tarball's `dist/dutch-data.js` on the pinned Bun, Bun 1.2.0, Node 24 and Node 26 (the same matrix as `ci.yml`) |
   | `docker-smoke` | Builds the image (linux/amd64, no push), checks `/healthz`, `pdftotext -v` and the SQLite cache |
   | `publish` | Publishes that tarball with npm trusted publishing (OIDC) |
   | `github-release` | Tag `vX.Y.Z` and a release with the `CHANGELOG.md` entry and the skill zips |
   | `docker` | `ghcr.io/j3lte/dutch-data:X.Y.Z`, `:X.Y`, `:X` (from 1.0 on) and `:latest`, for linux/amd64 and linux/arm64 |

   About `publish`:
   - It runs once `pack`, `smoke` and `docker-smoke` passed.
   - `NPM_CONFIG_PROVENANCE=true` makes it fail rather than publish without a provenance attestation.
   - It is the only job with `id-token: write`. It has no write access to the repository.

### Pinned actions

The actions in every workflow are pinned to full commit SHAs, with the version in a comment. To update one:

1. Resolve the new tag: `gh api repos/OWNER/REPO/git/ref/tags/vX.Y.Z`. For an annotated tag, follow `.object.url` to
   the commit.
2. Change the SHA and the comment together.

## One-time setup

### GitHub settings

- **Actions → General → Workflow permissions**: tick **Allow GitHub Actions to create and approve pull requests**.
  - The default token permission can stay read-only: every job asks for what it needs.
- After the first image push: **Packages → dutch-data → Package settings**, set the visibility to public.
- **Private vulnerability reporting** (`SECURITY.md` and the issue chooser link to it):
  - **Security → Private vulnerability reporting → Enable**, or
  - `gh api -X PUT repos/j3lte/dutch-data/private-vulnerability-reporting`.
- **Discussions with a Q&A category** (the issue chooser, `CONTRIBUTING.md` and `SCOPE.md` link to it):
  - `gh repo edit j3lte/dutch-data --enable-discussions`. This creates the default categories, Q&A among them.
  - Check that https://github.com/j3lte/dutch-data/discussions/categories/q-a opens.
  - If it does not, add a category named Q&A with the **Question / Answer** format under **Discussions → Categories**.

### Labels

The issue forms add `bug`, `enhancement`, `new-source` and `needs-triage`. `needs-info.yml` works on `needs-info`.

- A form silently drops a label the repository does not have.
- `triage-label.yml` (`gh issue edit --add-label needs-triage`) fails without it.
- `--force` updates a label that already exists:

```sh
gh label create bug          --force --color d73a4a --description "Something isn't working"
gh label create enhancement  --force --color a2eeef --description "A change to a tool or skill"
gh label create new-source   --force --color 0e8a16 --description "A new data source"
gh label create needs-triage --force --color fbca04 --description "Not looked at yet"
gh label create needs-info   --force --color d876e3 --description "Waiting for details from the reporter; closes after 14 days"
```

### npm: first publish

Trusted publishing can only be set up for a package that exists, so the first version goes out by hand.

- Do this before this workflow first runs on `main`.
- Until 0.1.0 is on npm, every push to `main` without changesets tries to publish it and fails on authentication.

```sh
git switch main && git pull                 # a clean tree at the commit you publish
bun install --frozen-lockfile
bun run build && bun run check:pack
npm publish --access public                 # npm, not bun publish: npm records the commit (gitHead) used below
```

Then on npmjs.com, in the package settings:

- **Trusted publishing → GitHub Actions**: organisation or user `j3lte`, repository `dutch-data`, workflow filename
  `release.yml`, environment empty.
- **Publishing access**: **Require two-factor authentication and disallow tokens**. Trusted publishing keeps working.

### First release dispatch

Last, the GitHub release and the Docker image for 0.1.0 (a dispatch only runs from `main`):

```sh
gh workflow run release.yml --ref main -f version=0.1.0
```

## Prereleases

```sh
bun run changeset pre enter next    # commit the generated .changeset/pre.json
bun run changeset pre exit          # back to normal releases
```

In pre mode the version PR produces `X.Y.Z-next.N`:

- It is published to the npm dist-tag `next` (never `latest`).
- It is marked as a prerelease on GitHub.
- The Docker image gets only its full version tag.

## When a release fails

First check what reached npm: `npm view @j3lte/dutch-data@X.Y.Z version`. An `E404` means it is not there.

| What you see | Go to |
| --- | --- |
| `pack`, `smoke`, `docker-smoke` or `publish` failed, X.Y.Z not on npm | [X.Y.Z is not on npm](#xyz-is-not-on-npm) |
| `github-release` or `docker` failed, X.Y.Z is on npm | [X.Y.Z is on npm, release or image missing](#xyz-is-on-npm-release-or-image-missing) |
| A run shows "Canceling since a higher priority waiting request ... exists" | [A run was cancelled before it started](#a-run-was-cancelled-before-it-started) |
| A bad version is on npm | [A bad version is published](#a-bad-version-is-published) |

### X.Y.Z is not on npm

Failure before or during `publish`. Pick the case that matches the fix.

**The cause is outside the code** (an npm or GitHub outage, a flaky runner, trusted publishing not set up):

- Fix the cause, then **Re-run failed jobs** on that run.
- It publishes X.Y.Z from the same commit.

**The fix is outside the paths in step 1** (the workflow, `scripts/`, tests):

- It needs no changeset. Merge it.
- The push finds no changesets and publishes X.Y.Z from the new commit.

**The fix is in a path from step 1** (`src/`, `dist/`, `skills/`, ...): X.Y.Z is skipped and never reaches npm.

- Why: such a fix needs a changeset to pass CI, and neither kind publishes X.Y.Z.
- An empty changeset (`--empty`) counts as pending, so select-mode picks `none` and nothing is published until a real
  changeset arrives.
- A real changeset opens a version PR for the next version instead.
- So add a real **patch** changeset with the fix. The version PR bumps to X.Y.Z+1.
- Just before you merge it, move the X.Y.Z entries in `CHANGELOG.md` under the X.Y.Z+1 heading and drop the X.Y.Z
  heading. Then X.Y.Z+1 and its GitHub release carry both entries.
- Edit last: every push to `main` with changesets regenerates the version PR branch.

### X.Y.Z is on npm, release or image missing

Failure after `publish` (`github-release`, `docker`).

- Use **Re-run failed jobs** on that run.
- If the run can no longer be re-run, `gh workflow run release.yml --ref main -f version=X.Y.Z` builds both from the
  commit that version was built from.

Where the dispatch finds that commit:

- A version published by hand with `npm publish` from a git checkout: its `gitHead`.
- A version published by this workflow has no `gitHead` (npm publishes the packed tarball and records none). The
  commit comes from its provenance attestation, accepted only when this repository built it.

Limits of the dispatch:

- It fails when it finds neither.
- It fails when it runs from any branch other than `main`.
- It moves `latest`, `:X.Y` and `:X` only when X.Y.Z is npm's latest version.

### A run was cancelled before it started

`cancel-in-progress: false` never cancels a running release. But GitHub keeps only one *pending* run per concurrency
group.

- When another run queues while one runs and one waits, the waiting one is cancelled ("Canceling since a higher
  priority waiting request ... exists").
- Dispatches share the group with pushes to `main`.
- If the cancelled run was the version PR merge, the newer run may have found new changesets and opened the next
  version PR instead of publishing.

Check npm, then:

- X.Y.Z is not on npm: open the cancelled run and **Re-run all jobs**. It runs on the merge commit, finds no
  changesets and publishes X.Y.Z.
- X.Y.Z is on npm, but its GitHub release or image is missing: `gh workflow run release.yml --ref main -f
  version=X.Y.Z`.

To avoid it, do not merge to `main` or dispatch while a release run is waiting.

### A bad version is published

A published npm version cannot be replaced.

- Ship a fix with a new patch changeset.
- `npm deprecate` the bad one if needed.
