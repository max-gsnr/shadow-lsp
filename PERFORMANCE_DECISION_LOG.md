# ShadowLSP performance decision log

## Goal and reproduction

Reduce the wall time to validate three competing patches with real TypeScript diagnostics and Node tests, preserving exact evidence, an untouched generated main, Docker containment for custom patches, and main re-verification on promotion. The target is 100× for equal work, not for replay. This experiment measures validation latency, not throughput, memory, end-user browser latency, or promotion speed.

With Node 24+ and Git: `npm ci && npm run bench`. To include custom validation, start Docker, pull `node:24-bookworm-slim`, then run `SHADOWLSP_BENCH_DOCKER=1 npm run bench`. `scripts/benchmark-observations.json` contains the recorded machine metadata, batch and individual samples, and candidate phase timings. `SHADOWLSP_BENCH_RUNS` changes the 12 warm validations per batch; `SHADOWLSP_BENCH_REPEATS` changes the three independent batches. Workspaces and Node processes are fresh for each batch; OS caches are not flushed.

The primary benchmark uses the same three newly generated patches in both runners on every iteration, alternating the order of the runner batches. Each variant changes the queue size expression: odd numbers preserve behavior via a fresh arithmetic expression; even numbers change behavior and fail a test. All candidates execute TypeScript diagnostics and targeted Node tests; the optimized runner cannot read or populate the result cache in this experiment. The benchmark checks the base diagnostics, each diagnostic and delta, and every parsed test case against legacy on each iteration; it rejects unexpected fallback, incomplete results, main changes, and cleanup warnings. Only immutable reviewed built-in inputs or the engine’s numeric fixture generator can enter the virtual runner. It does not measure uncached custom code as if it could run in-process.

Opening and the first validation are measured separately from warm validation, which means a warm *process*, not a repeated patch. **Memoized replay** measures exact same-content built-ins after one population run and skips compiler and tests; no equal-work speedup is attributed to it. Docker measures one custom candidate per validation, separately from the three-candidate numbers. Timings are wall-clock milliseconds; phase timings are per candidate and can overlap, so do not sum them to infer wall time. The report shows minimum, nearest-rank p50 and p95, mean, and maximum; observations above Q3 + 1.5 IQR are listed without removing them.

## Current measurements

Ubuntu 22.04.5 LTS, Linux 6.8.0-1060-aws x64; Intel(R) Xeon(R) Processor, 4 visible and available logical CPUs; 16,760,627,200 bytes of RAM; Node v24.24.0, npm 11.21.3, TypeScript 5.9.3, Git 2.56.1, Docker Engine 29.10.0. Docker image: `node:24-bookworm-slim`, `sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202`.

**Equal work: 17.114× at warm p50 (1877.421 → 109.704 ms)** with exact evidence parity for every fresh batch. Across the three batches, legacy warm p50 ranged from 1743.137 to 1891.089 ms and optimized warm p50 from 99.082 to 114.348 ms. An additional run with other local checks sharing CPU measured 15.510× (2111.421 → 136.136 ms); it is not pooled into the isolated run below.

| Path | Samples | Min | p50 | p95 | Mean | Max |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Fresh legacy, warm | 36 | 1614.047 | 1877.421 | 2205.702 | 1870.530 | 2234.788 |
| Fresh optimized, warm | 36 | 88.782 | 109.704 | 133.510 | 109.765 | 146.194 |
| Fresh legacy, first validation | 3 | 1627.476 | 1642.749 | 1806.247 | 1692.157 | 1806.247 |
| Fresh optimized, first validation | 3 | 130.254 | 130.458 | 156.710 | 139.141 | 156.710 |
| Fresh legacy, open plus first validation | 3 | 2438.188 | 2550.705 | 2616.055 | 2534.983 | 2616.055 |
| Fresh optimized, open plus first validation | 3 | 1010.929 | 1076.517 | 1103.903 | 1063.783 | 1103.903 |
| Memoized replay, warm (not equal work) | 36 | 9.651 | 11.735 | 16.882 | 13.244 | 46.801 |
| Custom Docker, warm (one candidate) | 36 | 2155.396 | 2443.681 | 2865.358 | 2472.987 | 2944.225 |

The warm latency rule flagged 146.194 ms optimized, 46.801 ms memoized replay and 2944.225 ms Docker; all remain in the table. No 32-second Docker outlier recurred. Three cold samples show the observed range, not a reliable tail estimate. Reaching 100× in this run would require a 18.774 ms fresh p50, versus 109.704 ms observed. The optimized outer windows alone measured 15.766 ms p50 and 15.903 ms mean; removing all work between those windows would change the operation and is not an optimization of equivalent validation.

## Independent audit: finding-by-finding response

1. **Fixed — unequal headline and unreproduced ratios.** The old 203.54× was **memoized replay** compared against full legacy execution, not equivalent validation. The reviewer’s 115.54× and 56.54× were also comparisons involving memoized replay and do not substitute for the equal-work result. The historical single-machine timings are superseded by the checked-in sample distributions. The old Docker maximum of 32,427.541 ms inflated the old mean; neither this nor any new tail sample is silently dropped.

2. **Fixed — attribution.** On the audit machine, the supplied profile measured a replay mean of 11.1748 ms; before-queued and after-done averaged 5.4072 and 5.6232 ms. Git child spawn-to-callback alone averaged 4.8021 and 5.0173 ms; lock operations averaged 0.8612 ms, the two directory listings 0.0591 and 0.0627 ms, and the intervening cache/event path 0.1443 ms. Treat the two outer windows as compound engine measurements, not Git timings. The before/after observations include locks and housekeeping.

3. **Measured prototypes — selectively adopted.** Each row below shows local ranges across the supplied script’s repeated comparisons against the pre-audit runner. Comparisons preserve full evidence for the supplied inputs; these are prototype results, not release throughput. No pairs were excluded.

| Comparison | Pairs (prototype faster) | Current min / p50 / p95 / mean / max | Prototype min / p50 / p95 / mean / max | Outcome |
| --- | ---: | --- | --- | --- |
| Guard and in-process mutex, memoized replay | 24 (24) | 9.061 / 9.695 / 17.708 / 10.672 / 21.598 | 0.586 / 0.828 / 2.014 / 0.975 / 2.123 | Rejected on correctness |
| Prestarted one-shot workers, first validation | 12 (11) | 110.464 / 147.905 / 184.267 / 150.136 / 184.267 | 97.659 / 110.171 / 126.619 / 112.852 / 126.619 | Adopted for first-validation latency |
| Prestarted workers, open plus first validation | 12 (5) | 1102.264 / 1249.175 / 1452.387 / 1269.323 / 1452.387 | 1161.263 / 1218.899 / 1454.180 / 1280.204 / 1454.180 | Modest p50 gain; no mean or p95 gain established |
| Single container, custom A | 5 (2) | 2336.001 / 2567.970 / 3559.081 / 2797.027 / 3559.081 | 2320.677 / 2370.501 / 3975.863 / 2738.357 / 3975.863 | Deferred: median improves, tail worsens, failure-domain parity not demonstrated |

The guard prototype omits cross-process coordination and uses file metadata rather than Git’s index and status semantics. Retained `proper-lockfile` and live porcelain checks; replacing the hot locks would break the cross-process contract even when the standalone test is faster. Docker batching only demonstrated successful candidate A. Both checks would share one container budget and timeout, and cancellation/partial outputs would need verified semantics before changing production; separate sandboxes are retained. The cold prototype moves startup earlier rather than eliminating it. Actual workers start only after snapshot verification; unused ones are unreferenced and expire. Fresh warm runs also start one-shot workers before the compiler yields results, overlapping worker startup with compiler work rather than retaining a permanent pool.

4. **Fixed — incomplete worker fallback.** Exit code alone is not evidence: require a complete five-case TAP report, consistent case and summary counts, and an exit status consistent with reported failures. Incomplete results go through the existing native worktree fallback; complete assertion failures still produce actionable, exact test results. Tests terminate workers before any TAP is emitted and verify native evidence parity. The worker timeout bounds that worker attempt, not the total across fallback; caller cancellation is not replaced with a retry.

5. **Reproduced — guard, isolation and promotion.** The supplied guard audit reproduced Git status agreement on edits, staged changes, quotes/newlines, symlinks, ignored artifact, gitlink, detached/unborn HEAD and CRLF cases. The Docker-enabled tests check reviewer-submitted patches and promotion; the virtual tests check cancellation, no-cache variants, exact passing and failing evidence, main checks, and native fallback. An unchanged custom patch cannot become a trusted built-in just because its bytes match. Promotion continues reapplying and rechecking main.

6. **Fixed — decision log completeness.** The ledger below states the goal, problem, rationale, evidence, risks and mitigation for each retained or rejected optimization. The six supplied scripts (including the common module) were run locally before edits; both normal and `--fresh` profiles were run. The new primary benchmark itself requires no external audit attachment.

## Decision ledger

| Decision | Goal and problem | Reason and measured impact | Risk and fix if observed |
| --- | --- | --- | --- |
| Measure the entire validation | Compare what the user waits for; phase-only measurements omit setup, guards and cleanup. | Wall time, boundary windows, phase timings and samples are recorded separately; per-iteration evidence equality is mandatory. | Machine and batch order can change latency; use independent repeats, alternate order, publish all samples and flag outliers. |
| Use the installed TypeScript API and reuse library ASTs | Avoid launching one cold compiler and re-parsing the same standard library per candidate. | Keep the actual compiler/options/formatter; raw candidate phases quantify diagnostics under each engine. | Host/path differences or stale libraries can change evidence; compare all fields to native and use the native runner for unsupported fixtures or toolchain changes. |
| Use a virtual shadow only for reviewed inputs | Avoid worktree creation and patch writes without executing arbitrary code in the host. | Manifest and baseline tree validate the fixed fixture; the benchmark exposes eliminated worktree and cleanup stages. | Workers do not sandbox arbitrary patches; only exact reviewed patches or generated numeric variants enter this path, while custom patches use Docker and unknown fixtures fall back. |
| Reuse compiler state with versioned source | Avoid cold TypeScript binding and checking on each changed source while retaining diagnostics. | The semantic builder checks affected content and does not disable compiler checks. Full benchmark quantifies the combined gain, not isolated attribution. | Stale results across changed source; distinct source versions, tests for multiple variants, and exact evidence comparison against native. |
| Memoize only deterministic finished results | Avoid repeating identical work for the three known built-ins, not new variants. | Cache entries are per workspace, bounded and cloned; report memoized replay on its own. | Poisoned or stale evidence; only complete verified results qualify and live main checks remain. Promotion does not trust the cache in place of re-verification. |
| Retain authoritative Git guards and repository locks | Keep the working tree and base trustworthy across cooperating processes; avoid redundant commit queries when HEAD is still baseline. | One porcelain query per boundary covers HEAD and status; the faster stat/mutex prototype is not equivalent (finding 3). | External operations can change and revert between checks; do not claim a continuous snapshot. Keep promotion locked with its own base check. |
| Distinguish full validation, fallback and replay | Avoid presenting reused or incomplete evidence as a new set of checks. | Separate strategies, reject partial worker evidence, and keep replay out of the headline. | A retry adds latency; treat only infrastructure failures as fallback, keep valid assertion failures, and honor caller cancellation. |
| Overlap worker startup | Reduce the thread startup delay on uncached checks. | Prestart at most one initial worker per built-in, and overlap startup with diagnostics when those are gone; see prototype comparison. | Startup contention or idle memory; workers are one-shot, unreferenced while idle and expire. Do not claim a startup-plus-validation mean win from the prototype. |
| Retain independent Docker checks | Preserve per-check isolation, resource limits and timeout behavior. | The prototype saves a launch and reduces the median but worsens p95 under this trial; separate startup and compiler costs remain. | Shared container and timeout change failure behavior; revisit with separate child deadlines, abort cleanup and full parity on failed/custom runs before adoption. |

## Limits and next experiments

No timing run proves a universal lower bound. For fixed, measured before-queued and after-done windows their means add, and eliminating everything between them cannot beat their sum **if those windows stay unchanged**. For the reviewer profile reproduced above, 5.4072 + 5.6232 = 11.0304 ms of 11.1748 ms; that conditional upper limit on further **memoized replay** speedup by removing intervening work is about 1.013×. It says nothing about new-content compiler or test cost.

For fresh patches, test startup, affected diagnostics and the two authoritative main observations are all measurable; their work can overlap, so summing candidate phases is not a lower-bound proof. At 100×, the allowable fresh p50 is the measured legacy p50 divided by 100. Optimizing guards alone cannot remove compiler, worker or assertion execution. A possible next experiment is a native Git-status backend with equivalent cross-process locking, tested against arbitrary index/ref and worktree transitions. Another is isolated test or compiler startup with a separately measured total-open plus validation budget. For custom patches the remaining costs include two container launches, compiler/test execution and cleanup; any batched replacement needs error, timeout and resource-boundary parity. Promotion and reset are separate Git mutations; these numbers do not set a floor on either.
