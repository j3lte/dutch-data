# Contributing

Every issue is judged against the bar in [`SCOPE.md`](./SCOPE.md). Read it first.

## Where each request goes

| You have | Go to |
| --- | --- |
| A tool, skill, server or CLI bug | [Bug issue](https://github.com/j3lte/dutch-data/issues/new?template=bug.yml) |
| A change to an existing tool or skill | [Idea or feedback issue](https://github.com/j3lte/dutch-data/issues/new?template=idea.yml) |
| A public data source the tools can't reach | [New data source issue](https://github.com/j3lte/dutch-data/issues/new?template=new-source.yml) |
| A question, or "how do I...?" | [Discussions: Q&A](https://github.com/j3lte/dutch-data/discussions/categories/q-a) |
| A security problem (SSRF guard, auth, rate limit) | [Private advisory](https://github.com/j3lte/dutch-data/security/advisories/new), see [`SECURITY.md`](./SECURITY.md) |
| A wrong figure in the upstream data itself | The data provider (CBS, Politie, ...). Here only if a tool should warn about it. |

## Issues written with AI

Agents are welcome to help, but you post the issue, so you own it:

- **One problem per issue.** Several findings from one session are several issues, or none.
- **Short.** If it does not fit on one screen, cut it.
- **Repro first.** The tool name and its exact input, or the CLI command, come before any analysis.
- **No pasted specs.** No full proposals, plans, or rewritten `SKILL.md` files. Describe the problem; the fix is ours
  to design.
- **Not your project's issues.** If your agent files the specs or tickets for your own project here, it has the wrong
  repo.

## Pull requests

Open an issue first and wait until it is accepted: a pull request without one is closed. (This is for external
contributors; the maintainer may open pull requests directly.) When it is accepted:

1. Read [`AGENTS.md`](./AGENTS.md): the coding standards, hard rules and acceptance checklist apply to every change,
   whether a person or an agent writes it.
2. One change per pull request, with tests (`bun test` stays offline; mock `fetch`).
3. Add a changeset for anything users notice: `bun run changeset`.
4. Run `bun run build` and commit `dist/` with the source change. CI fails when the committed bundle is stale.
5. A changed source: `CACHE_DIR=$(mktemp -d) bun run test:live <source>` passes (it calls the real API, so keep it polite).

New sources follow [`docs/adding-a-source.md`](./docs/adding-a-source.md), after their "New data source" issue is
accepted (external contributors; the maintainer may start one directly).
