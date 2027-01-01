import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { builtInCandidates, sourceFile } from "../src/engine/candidates.ts";
import { diagnosticDelta, git, parseDiagnostics, publicError } from "../src/engine/checks.ts";
import { openTrustedShadow } from "../src/engine/trusted-shadow.ts";
import { Workspace } from "../src/engine/workspace.ts";
import type { CandidateEvent } from "../src/engine/workspace.ts";

test("diagnostics compare by content and count duplicates, not shifted lines", () => {
  assert.deepEqual(parseDiagnostics(""), []);
  const baseline = parseDiagnostics("queue.ts(3,2): error TS2322: Wrong type\n  With more detail\nqueue.ts(4,2): error TS2322: Wrong type\n  With more detail\n");
  const current = parseDiagnostics("queue.ts(5,2): error TS2322: Wrong type\n  With more detail\nwarning TS1234: A warning\n");
  assert.deepEqual(diagnosticDelta(baseline, current), {
    errorDelta: -1, warningDelta: 1, fixedDiagnostics: [baseline[1]], newDiagnostics: [current[1]],
  });
});

test("client errors redact absolute paths while retaining relative paths", () => {
  assert.equal(publicError("Failed at /var/local/runtime/candidate.patch"), "Failed at candidate.patch");
  assert.equal(publicError("File src/nested/task-queue.ts"), "File src/nested/task-queue.ts");
  assert.equal(publicError("File C:\\Users\\name\\runtime\\candidate.patch"), "File candidate.patch");
});

test("competing worktrees validate in parallel; promotion and reset update only the sample", async (t) => {
  const runtime = await mkdtemp(join(tmpdir(), "shadowlsp-test-"));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const workspace = await Workspace.open(runtime);
  const before = await workspace.getMainWorkspaceStatus();
  const readMain = () => readFile(join(workspace.main, sourceFile), "utf8");
  const original = await readMain();
  assert.equal(before.baselineDiagnostics.length, 3);
  assert.equal(before.untouched, true);

  const events: CandidateEvent[] = [];
  let inFlight: Promise<string[]> | undefined;
  const validation = await workspace.runCandidates(workspace.candidates, (event) => {
    events.push(event);
    if (event.step === "running_lsp" && !inFlight) {
      inFlight = Promise.all([readMain(), git(["status", "--short"], workspace.main), git(["rev-parse", "HEAD"], workspace.main)]);
    }
  });

  const firstTest = events.findIndex((event) => event.step === "running_tests");
  assert.deepEqual(events.slice(0, firstTest).filter((event) => event.step === "creating_worktree").map((event) => event.candidateId), ["a", "b", "c"]);
  assert.deepEqual(await inFlight, [original, "", before.commit]);
  assert.equal(validation.mainUntouched, true);
  assert.deepEqual(await workspace.getMainWorkspaceStatus(), before);
  assert.deepEqual(validation.results.map((result) => [
    result.step, result.delta?.errorDelta, result.delta?.warningDelta, result.tests?.passed, result.tests?.failed,
  ]), [["done", -3, 0, 5, 0], ["done", -1, 0, 0, 1], ["done", -3, 0, 0, 1]], validation.results.map((result) => result.message).filter(Boolean).join("; "));
  assert.equal(validation.results[1].tests?.cases.filter((result) => result.passed).length, 4);
  assert.equal(validation.results[2].tests?.cases.filter((result) => result.passed).length, 4);
  assert.equal(validation.results[1].delta?.newDiagnostics.length, 1);
  assert.equal(validation.results[2].tests?.cases.find((result) => !result.passed)?.name, "rejects new tasks at capacity");
  assert.equal((await git(["worktree", "list", "--porcelain"], workspace.main)).split("\n").filter((line) => line.startsWith("worktree ")).length, 1);
  await assert.rejects(workspace.promoteCandidate(workspace.candidates[2], validation), /TypeScript errors or failing tests/);

  const promotion = await workspace.promoteCandidate(workspace.candidates[0], validation);
  assert.equal(promotion.workspace.promoted, "Strict Type-Safe Fix");
  assert.equal(promotion.workspace.clean, true);
  assert.equal(promotion.workspace.untouched, false);
  assert.notEqual(promotion.workspace.commit, before.commit);
  assert.deepEqual(promotion.workspace.diagnostics, []);
  assert.equal(promotion.tests.passed, 5);
  assert.notEqual(await readMain(), original);
  await git(["config", "--local", "tag.gpgSign", "true"], workspace.main);
  await git(["tag", "-d", "shadowlsp-baseline"], workspace.main);
  assert.deepEqual((await (await Workspace.open(runtime)).getMainWorkspaceStatus()).diagnostics, []);
  assert.equal(await git(["rev-parse", "refs/tags/shadowlsp-baseline"], workspace.main), before.commit);
  await assert.rejects(workspace.runCandidates(workspace.candidates), /Reset to the clean baseline/);
  assert.deepEqual(await workspace.resetMainWorkspace(), before);
  assert.equal(await readMain(), original);
});

test("empty selections and off-target patches are rejected without changing the sample", async (t) => {
  const runtime = await mkdtemp(join(tmpdir(), "shadowlsp-rejection-test-"));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const workspace = await Workspace.open(runtime);
  assert.throws(() => workspace.select([]), /Select at least one/);
  assert.throws(() => workspace.select([], ""), /non-empty/);
  const patch = [
    "diff --git a/package.json b/package.json", "--- a/package.json", "+++ b/package.json",
    "@@ -1 +1 @@", '-{ "name": "dispatch-queue", "private": true, "type": "module" }',
    '+{ "name": "changed", "private": true, "type": "module" }', "",
  ].join("\n");
  const [candidate] = workspace.select([], patch);
  const run = await workspace.runCandidates([candidate]);
  assert.equal(run.results[0].step, "error");
  assert.match(run.results[0].message ?? "", /may modify only src\/task-queue\.ts/);
  assert.equal(run.mainUntouched, true);
  await assert.rejects(workspace.promoteCandidate(candidate, run), /Only a completed candidate/);
});

test("virtual and cached built-ins match native CLI results and retain live Git guards", async (t) => {
  const runtime = await mkdtemp(join(tmpdir(), "shadowlsp-perf-test-"));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const workspace = await Workspace.open(runtime, "default");
  const legacy = await Workspace.open(runtime, "legacy");
  assert.deepEqual((await workspace.getMainWorkspaceStatus()).diagnostics, (await legacy.getMainWorkspaceStatus()).diagnostics);
  const evidence = ({ candidateId, diagnostics, delta, tests }: CandidateEvent) => ({ candidateId, diagnostics, delta, tests });
  const original = (await legacy.runCandidates(legacy.candidates)).results.map(evidence);
  const controller = new AbortController();
  const interrupted = await Workspace.open(runtime, "default");
  await assert.rejects(interrupted.runCandidates(interrupted.candidates, (event) => {
    if (event.candidateId === "b" && event.step === "running_tests") controller.abort(new Error("Cancel virtual worker"));
  }, controller.signal), /Cancel virtual worker/);
  const first = await workspace.runCandidates(workspace.candidates);
  assert.deepEqual(first.results.map(evidence), original);
  assert.ok(first.results.every((result) => result.strategy === "virtual"));
  first.results[0].tests!.cases[0].name = "caller mutation";
  const warm = await workspace.runCandidates(workspace.candidates);
  assert.deepEqual(warm.results.map(evidence), original);
  assert.ok(warm.results.every((result) => result.strategy === "cached"));
  for (const variant of [1, 2, 1]) {
    const fresh = await workspace.runBuiltInVariant(variant);
    assert.ok(fresh.mainUntouched);
    assert.ok(fresh.results.every((result) => result.strategy === "virtual"));
    assert.deepEqual(fresh.results.map(evidence), (await legacy.runBuiltInVariant(variant)).results.map(evidence));
    assert.equal(fresh.results[0].tests?.failed, variant === 2 ? 1 : 0);
  }
  assert.throws(() => workspace.runBuiltInVariant(0), /Invalid built-in variant/);
  assert.deepEqual((await workspace.runCandidates(workspace.candidates)).results.map(evidence), original);
  const failWorker = t.mock.method(Worker.prototype, "postMessage", function (this: Worker) {
    void this.terminate();
  });
  try {
    const fallback = await workspace.runBuiltInVariant(3);
    assert.ok(fallback.results.every((result) => result.step === "done" && result.strategy === undefined));
    assert.deepEqual(fallback.results.map(evidence), (await legacy.runBuiltInVariant(3)).results.map(evidence));
  } finally {
    failWorker.mock.restore();
  }
  assert.deepEqual((await readdir(runtime)).filter((name) => name.startsWith("run-")), []);
  const removedCheckout = join(runtime, "run-2147483647-abcdef");
  await git(["worktree", "add", "--detach", removedCheckout, "HEAD"], workspace.main);
  await rm(removedCheckout, { recursive: true });
  assert.equal((await workspace.runCandidates(workspace.select(["a"]))).results[0].strategy, "cached");
  assert.doesNotMatch(await git(["worktree", "list", "--porcelain"], workspace.main), /run-2147483647-abcdef/);
  const untracked = join(workspace.main, "# first line might look like a header");
  await writeFile(untracked, "local edit");
  await assert.rejects(workspace.runCandidates(workspace.candidates), /uncommitted/);
  await rm(untracked);
  const changed = await workspace.runCandidates(workspace.candidates, (event) => {
    if (event.candidateId === "a" && event.step === "done") {
      writeFileSync(untracked, "during validation");
    }
  });
  assert.equal(changed.mainUntouched, false);
  await rm(untracked);

  const testFile = "test/task-queue.test.mjs";
  const contents = await readFile(join(workspace.main, testFile), "utf8");
  await writeFile(join(workspace.main, testFile), contents + "\ntest('local suite addition', () => {});\n");
  await git(["add", "--", testFile], workspace.main);
  await git(["-c", "commit.gpgSign=false", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "core.hooksPath=/dev/null", "commit", "-m", "Alternate fixture"], workspace.main);
  await git(["-c", "tag.gpgSign=false", "tag", "-f", "shadowlsp-baseline"], workspace.main);
  const altered = await Workspace.open(runtime, "default");
  const fallback = await altered.runCandidates(altered.select(["a"]));
  assert.equal(fallback.results[0].strategy, undefined);
  assert.equal(fallback.results[0].tests?.passed, 6);
});

test("partial worker TAP falls back to native and cannot populate the replay cache", async (t) => {
  const runtime = await mkdtemp(join(tmpdir(), "shadowlsp-partial-tap-"));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const workspace = await Workspace.open(runtime, "default");
  const legacy = await Workspace.open(runtime, "legacy");
  const [candidate] = workspace.select(["a"]);
  const native = (await legacy.runCandidates(legacy.select(["a"]))).results[0];
  assert.equal(native.tests?.passed, 5);
  const fault = t.mock.method(Worker.prototype, "postMessage", function (this: Worker) {
    const rows = native.tests!.cases.slice(0, 4).map(({ name }, index) => "ok " + (index + 1) + " - " + name);
    this.stdout!.emit("data", ["TAP version 13", ...rows, "1..5", "# tests 5", "# pass 4", "# fail 1", ""].join("\n"));
    this.emit("message", "complete");
    void this.terminate();
  });
  try {
    const fallback = (await workspace.runCandidates([candidate])).results[0];
    assert.equal(fallback.strategy, undefined);
    assert.deepEqual(fallback.tests, native.tests);
    assert.deepEqual(fallback.diagnostics, native.diagnostics);
    assert.deepEqual(fallback.delta, native.delta);
  } finally {
    fault.mock.restore();
  }
  const retry = (await workspace.runCandidates([candidate])).results[0];
  assert.equal(retry.strategy, "virtual");
  assert.deepEqual(retry.tests, native.tests);
  assert.equal((await workspace.runCandidates([candidate])).results[0].strategy, "cached");
});

test("trusted worker reserve replenishes up to three single-use workers and expires while idle", async (t) => {
  const runtime = await mkdtemp(join(tmpdir(), "shadowlsp-reserve-"));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const workspace = await Workspace.open(runtime, "default");
  const sent = t.mock.method(Worker.prototype, "postMessage");
  try {
    for (const variant of [1, 2]) {
      const result = await workspace.runBuiltInVariant(variant);
      assert.ok(result.results.every(({ strategy }) => strategy === "virtual"));
      await nextTurn();
      assert.equal(workspace.getWorkerReserveStats()?.idle, 3);
    }
    assert.equal(sent.mock.callCount(), 6);
    assert.equal(new Set(sent.mock.calls.map(({ this: worker }) => worker)).size, 6);
    assert.ok(workspace.getWorkerReserveStats()!.leased >= 3);
    await delay(2600);
    assert.equal(workspace.getWorkerReserveStats()?.idle, 0);
    assert.ok(workspace.getWorkerReserveStats()!.idleExpired >= 3);
    assert.equal((await workspace.runBuiltInVariant(3)).results[0].strategy, "virtual");
  } finally {
    sent.mock.restore();
  }
});

test("CRLF template checkouts match the canonical Git blobs and virtual overlays", async (t) => {
  const runtime = await mkdtemp(join(tmpdir(), "shadowlsp-crlf-test-"));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const workspace = await Workspace.open(runtime, "legacy");
  const commit = await git(["rev-parse", "HEAD"], workspace.main);
  const template = join(runtime, "crlf-template");
  for (const path of [sourceFile, "package.json", "tsconfig.json", "test/task-queue.test.mjs"]) {
    const checkout = join(template, path);
    const contents = await readFile(join(workspace.main, path), "utf8");
    await mkdir(dirname(checkout), { recursive: true });
    await writeFile(checkout, contents.replace(/\r?\n/g, "\r\n"));
  }
  const candidates = builtInCandidates(await readFile(join(template, sourceFile), "utf8"));
  assert.deepEqual(candidates, workspace.candidates);
  const patches = new Map(candidates.map(({ id, patch }) => [id, patch]));
  const shadow = await openTrustedShadow(template, workspace.main, commit, patches, true);
  assert.ok(shadow);
  assert.deepEqual(shadow.diagnose("a"), []);
  assert.equal((await shadow.prepareTest("a")()).passed, 5);

  await writeFile(join(template, "package.json"), "{}\r\n");
  assert.equal(await openTrustedShadow(template, workspace.main, commit, patches, true), undefined);
});

test("a test suite that cannot import patched source fails validation and cannot promote", async (t) => {
  const runtime = await mkdtemp(join(tmpdir(), "shadowlsp-suite-failure-"));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const workspace = await Workspace.open(runtime);
  const candidate = { ...workspace.candidates[0], patch: [
    "diff --git a/src/task-queue.ts b/src/task-queue.ts", "--- a/src/task-queue.ts", "+++ b/src/task-queue.ts",
    "@@ -1,2 +1,2 @@", "-export class TaskQueue<T> {", "+class TaskQueue<T> {", "   private items: T[] = [];", "",
  ].join("\n") };
  const validation = await workspace.runCandidates([candidate]);
  assert.equal(validation.results[0].tests?.passed, 0);
  assert.equal(validation.results[0].tests?.failed, 1);
  assert.equal(validation.results[0].tests?.cases[0].name, "test/task-queue.test.mjs");
  assert.match(validation.results[0].tests?.cases[0].detail ?? "", /does not provide an export/);
  await assert.rejects(workspace.promoteCandidate(candidate, validation), /TypeScript errors or failing tests/);
  assert.equal((await workspace.getMainWorkspaceStatus()).untouched, true);
});

test("reset restores the baseline even when the previous custom commit cannot be diagnosed", async (t) => {
  const runtime = await mkdtemp(join(tmpdir(), "shadowlsp-offline-reset-"));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const workspace = await Workspace.open(runtime);
  const before = await workspace.getMainWorkspaceStatus();
  await git(["-c", "user.name=ShadowLSP", "-c", "user.email=demo@shadowlsp.local", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-m", "Promote Custom Patch", "-m", "custom"], workspace.main);
  const originalHost = process.env.DOCKER_HOST;
  t.after(() => {
    if (originalHost === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = originalHost;
  });
  process.env.DOCKER_HOST = "unix://" + join(runtime, "unavailable.sock");
  assert.deepEqual(await workspace.resetMainWorkspace(), before);
});

test("custom TypeScript runs and promotes through the Docker sandbox", { skip: process.env.SHADOWLSP_TEST_DOCKER !== "1" }, async (t) => {
  const runtime = await mkdtemp(join(tmpdir(), "shadowlsp-custom-test-"));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const workspace = await Workspace.open(runtime);
  const [candidate] = workspace.select([], workspace.candidates[0].patch);
  const run = await workspace.runCandidates([candidate]);
  assert.equal(run.results[0].step, "done", run.results[0].message);
  assert.equal(run.results[0].strategy, undefined);
  assert.equal(run.results[0].delta?.errorDelta, -3);
  assert.equal(run.results[0].tests?.passed, 5);
  assert.equal(run.mainUntouched, true);
  const promotion = await workspace.promoteCandidate(candidate, run);
  assert.equal(promotion.tests.passed, 5);
  assert.deepEqual((await (await Workspace.open(runtime)).getMainWorkspaceStatus()).diagnostics, []);
  const patch = await git(["diff", "HEAD", "HEAD^", "--", sourceFile], workspace.main);
  const [followUp] = workspace.select([], patch);
  const nextRun = await workspace.runCandidates([followUp]);
  assert.equal(nextRun.mainUntouched, true);
  assert.equal(nextRun.results[0].step, "done", nextRun.results[0].message);
  assert.equal(nextRun.results[0].baseCommit, promotion.workspace.commit);
  assert.equal(nextRun.results[0].delta?.errorDelta, 3);
  const nextPromotion = await workspace.promoteCandidate(followUp, nextRun, { force: true });
  assert.equal(nextPromotion.delta.errorDelta, 3);
  assert.equal((await workspace.resetMainWorkspace()).untouched, true);
});
