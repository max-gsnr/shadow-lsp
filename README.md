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

Built-in candidates work after `npm ci && npm start` without Docker. For **Custom patch**, start Docker and run `docker pull node:24-bookworm-slim` first. The editor shows whether the sandbox is ready and offers a starter diff. Custom patches must be no larger than 32 KiB and may edit only `src/task-queue.ts`. They run in a Docker container with no network, read-only mounts, a non-root user, and resource limits. There is no host fallback because a Git worktree does not isolate executing code. Do not use this demo as a multi-tenant service or run a promoted untrusted patch outside the container.

## CLI

```sh
npm run cli -- run
npm run cli -- run --promote a
npm run cli -- --promote a  # validate only A, then promote
npm run cli -- --promote c --force  # explicitly accept failing checks
npm run cli -- --reset
```

The CLI and dashboard use the same runtime by default. Independent validations run concurrently; mutations of the sample repo are serialized. Promotion requires unchanged main and passing checks unless explicitly overridden. The CLI cleans up on SIGINT/SIGTERM, and startup or reset sweeps orphaned worktrees. Use `SHADOWLSP_RUNTIME` to override the generated workspace location, and `PORT` / `HOST` to configure the HTTP listener.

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
| `GET /api/workspace/files` | Commit and exact contents of the sample source and test files at current main HEAD |
| `POST /api/runs` | Start a run with `{"candidateIds":["a","b","c"]}`; optional `customPatch` is a unified diff |
| `GET /api/runs/:runId/stream` | SSE candidate steps, diagnostic deltas, test results, and completion; replays earlier events |
| `POST /api/runs/:runId/promote/:candidateId` | Promote a completed candidate and re-verify main; requires `{"force":true}` to accept failed checks |
| `POST /api/reset` | Restore the generated main repository to the baseline |

Send JSON on POST requests (an empty object for normal promotion and reset). Run history is in memory; promoted commits persist in the generated repository.

Diagnostic deltas compare against the main commit used to create the shadow worktrees. The custom patch editor shows the source and tests for current main, including after a promotion. Built-in patches and the starter diff target the original commit; reset to replay them.

## Checks

```sh
npm run typecheck
npm test
SHADOWLSP_TEST_DOCKER=1 npm test  # also exercise custom validation and promotion
```
