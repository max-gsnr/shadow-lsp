# ShadowLSP

ShadowLSP compares candidate patches to a real TypeScript baseline in parallel Git worktrees. The browser inspector streams compiler and targeted test results. Only an explicit promotion changes the generated main workspace.

## Quickstart

Requires Git and Node.js 24 or later. Docker is optional for the three built-in patches and required for custom patches.

```sh
npm ci
npm start
```

Open **http://127.0.0.1:3000**, click **Run Shadow Validation**, and compare the candidates. Expand any card to inspect its diagnostics, test cases, or diff. Promote **Strict Type-Safe Fix**, then click **Reset Repo** to replay the run. To try a custom patch, copy a built-in unified diff, edit it, and save it in **Custom patch**.

| Candidate | TypeScript delta | Targeted tests |
| --- | --- | --- |
| A — Strict Type-Safe Fix | −3 errors, +0 warnings | 5/5 pass |
| B — Quick Heuristic Patch | −1 error, +0 warnings | 4/5 pass |
| C — Aggressive Refactor | −3 errors, +0 warnings | 4/5 pass |

To enable custom patches, run `docker pull node:24-bookworm-slim`. The server never pulls images during a request. Custom patches must edit only the existing `src/task-queue.ts` in the generated sample. They are checked in a Docker container with no network, read-only mounts, a non-root user, and resource limits. A worktree alone is not a sandbox. Do not use this demo as a multi-tenant service or run a promoted untrusted patch outside the container.

## CLI

```sh
npm run cli -- run
npm run cli -- run --promote a
npm run cli -- --promote a  # validate only A, then promote
npm run cli -- --reset
```

The CLI and dashboard use the same runtime by default. Don't run CLI commands against the same runtime while a dashboard action is in flight. Use `SHADOWLSP_RUNTIME` to override the generated workspace location, and `PORT` / `HOST` to configure the HTTP listener.

Non-loopback listeners require `SHADOWLSP_API_TOKEN`. When set, all POST requests require `Authorization: Bearer <token>`. Use an API client for authenticated mutations; the dashboard does not store a token. Leave the token unset for the default local dashboard.

## How it works

```text
                         ┌─ detached worktree A → tsc → node:test ─┐
Sample repo @ baseline ──┼─ detached worktree B → tsc → node:test ─┼─ CLI / SSE
                         └─ detached worktree C → tsc → node:test ─┘
                                          optional custom → Docker
Selected completed patch → main checkout → re-verify → commit
```

On first use, the runner initializes `sample-template/` as a separate Git repository in `.shadow-lsp-runtime/sample-repo/`. Each candidate checks out the baseline commit, applies its unified diff, and compares compiler diagnostics by file, severity, code, and message. The main checkout is checked before and after validation. Worktrees are removed when they finish. Promotion reapplies the exact validated diff, executes the checks on main, and commits; reset returns to the tagged baseline.

## API

| Method and path | Behavior |
| --- | --- |
| `GET /api/status` | Main commit and cleanliness, baseline and current diagnostics, available candidates |
| `POST /api/runs` | Start a run with `{"candidateIds":["a","b","c"]}`; optional `customPatch` is a unified diff |
| `GET /api/runs/:runId/stream` | SSE candidate steps, diagnostic deltas, test results, and completion; replays earlier events |
| `POST /api/runs/:runId/promote/:candidateId` | Promote a completed candidate that passed all tests and re-verify main |
| `POST /api/reset` | Restore the generated main repository to the baseline |

Send JSON on POST requests (an empty object for promote and reset). Run history is in memory; promoted commits persist in the generated repository.

## Checks

```sh
npm run typecheck
npm test
SHADOWLSP_TEST_DOCKER=1 npm test  # also exercise custom validation and promotion
```
