# ShadowLSP

ShadowLSP compares candidate patches to a real TypeScript baseline. The browser inspector streams compiler and targeted test results. Only an explicit promotion changes the generated main workspace.

## Quickstart

Requires Git and Node.js 24 or later. Docker is optional for the three built-in patches and required for custom patches.

```sh
npm ci
npm start
```

Open **http://127.0.0.1:3000**, click **Run Shadow Validation**, and compare the candidates. Expand any card to inspect its diagnostics, test cases, or diff. Promote **Strict Type-Safe Fix**, then click **Reset Repo** to replay the run. To try a custom patch, copy a built-in unified diff, edit it, and save it in **Custom patch**.

To build the compiled distribution, run `npm ci && npm run build:dist` from the source root. Copy or archive `dist/` as a unit. From the compiled root, run `npm ci` (including dev dependencies; the runner uses TypeScript), then `npm start`, `npm run cli -- run`, or `npm run cli -- --reset`. No TypeScript application entrypoint is needed; the sample fixture intentionally still contains TypeScript source.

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
Reviewed built-in snapshot → virtual compiler + isolated Node workers ─┐
                   same immutable inputs → in-process cached evidence ──┼─ CLI / SSE
Custom patch → detached worktree → Docker → tsc + node:test ─────────────┘
Selected completed patch → main checkout → re-verify → commit
```

On first use, the runner initializes `sample-template/` as a separate Git repository in `.shadow-lsp-runtime/sample-repo/`. The optimized runner checks the built-in patches against a reviewed immutable snapshot and can reuse matching results in the same server process. It accepts only a complete structured test result from a clean worker exit; invalid evidence triggers native validation without populating the cache. A process-wide limit of three live, single-use workers covers the idle reserve and active jobs. The main checkout is checked before and after every validation, including cache hits. Unrecognized input uses the worktree path; custom patches are never executed in a worker or cached and run only in Docker. Promotion reapplies the validated diff and rechecks main before committing; reset returns to the tagged baseline.

Set `SHADOWLSP_LEGACY_RUNNER=1` to always use real worktrees and subprocesses. In both captures below, warm validation of three previously unseen built-in patches ran the compiler and tests in both runners and produced identical evidence. Values are in ms (p50 / p95 / mean), with 125 ms between fresh requests.

| Warm workload | Project Xeon, 4 logical CPUs | Independent Round 6 reviewer Xeon, 8 logical CPUs |
| --- | ---: | ---: |
| Fresh legacy | 1989.831 / 2821.325 / 2075.303 | 1240.143 / 2020.068 / 1309.651 |
| Fresh optimized | 82.840 / 125.541 / 86.896 | 68.996 / 115.949 / 74.540 |
| Memoized replay (skips compiler and tests) | 11.481 / 16.945 / 12.305 | 11.221 / 21.863 / 12.576 |
| Custom Docker (one candidate) | 2801.906 / 3109.305 / 2807.385 | 2649.298 / 4630.821 / 2781.198 |

The project 4-CPU Xeon measured paired fresh warm p50 ratios of **25.029×, 25.016× and 23.239×**. The independent reviewer's 8-CPU Xeon measured **17.173×, 17.146× and 19.947×** on the pre-fix PR #9 baseline. These are observations on those hosts and that schedule, not a general speedup range. Run `SHADOWLSP_BENCH_IDLE_MS=125 SHADOWLSP_BENCH_DOCKER=1 npm run bench` to reproduce the workload and calculate your own paired ratios. See [the performance decision log](PERFORMANCE_DECISION_LOG.md) for the exact environments, Git trust policy, cold-start comparison, methodology and limitations.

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
npm run bench                    # fresh patch parity and latency, plus separate memoized replay
SHADOWLSP_BENCH_IDLE_MS=125 SHADOWLSP_BENCH_DOCKER=1 npm run bench  # reproduce the recorded schedule and Docker measurements
```
