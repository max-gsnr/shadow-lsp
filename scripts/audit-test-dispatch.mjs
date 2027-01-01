import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { availableParallelism, cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { Workspace } from "../src/engine/workspace.ts";

const exec = promisify(execFile);
const script = fileURLToPath(import.meta.url);
const stats = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  return [sorted[Math.ceil(sorted.length / 2) - 1], sorted[Math.ceil(sorted.length * .95) - 1],
    values.reduce((a, b) => a + b, 0) / values.length].map(n => +n.toFixed(3));
};

async function child(arm, batch, pause, cancelAt) {
  const root = await mkdtemp(join(tmpdir(), "shadowlsp-dispatch-"));
  try {
    const start = performance.now();
    const ws = await Workspace.open(root, "default");
    const open = performance.now() - start;
    const { baselineDiagnostics } = await ws.getMainWorkspaceStatus();
    if (arm === "early") {
      const prepare = ws.shadow.prepareTest;
      ws.shadow.prepareTest = (...args) => {
        const run = prepare(...args);
        const result = run();
        void result.catch(() => {});
        return Object.assign(() => result, { close: run.close });
      };
    }
    if (cancelAt) {
      let posts = 0;
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (...args) {
        posts++;
        return post.apply(this, args);
      };
      try {
        const controller = new AbortController();
        await assert.rejects(ws.runCandidates(ws.candidates, ({ step }) => {
          if (step === cancelAt) controller.abort(new Error("audit cancellation"));
        }, controller.signal), /audit cancellation/);
        return { posts, live: ws.getWorkerReserveStats().live, cache: ws.trustedResults.size };
      } finally {
        Worker.prototype.postMessage = post;
      }
    }
    const warm = [];
    const evidence = [];
    for (let i = 0; i <= 12; i++) {
      if (i && pause) await delay(pause);
      const t = performance.now();
      const validation = await ws.runBuiltInVariant(batch * 13 + i + 1);
      if (i) warm.push(performance.now() - t);
      assert.equal(validation.mainUntouched, true);
      assert.equal(validation.results.length, 3);
      evidence.push(validation.results.map(({ candidateId, step, strategy, diagnostics, delta, tests, cleanupWarning }) => {
        assert.equal(step, "done");
        assert.equal(strategy, "virtual");
        assert.equal(cleanupWarning, undefined);
        assert.equal(tests?.cases.length, 5);
        return { candidateId, diagnostics, delta, tests };
      }));
    }
    return { open, warm, proof: { baselineDiagnostics, evidence } };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function run(arm, batch, pause, cancelAt = "") {
  const { stdout } = await exec(process.execPath, [script, "--child", arm, String(batch), String(pause), cancelAt],
    { timeout: 30_000 });
  return JSON.parse(stdout);
}

async function compare() {
  const cancellation = {};
  for (const stage of ["applying_patch", "running_tests"]) {
    const normal = await run("normal", 0, 0, stage);
    const early = await run("early", 0, 0, stage);
    assert.deepEqual(normal, { posts: 0, live: 0, cache: 0 });
    assert.equal(early.live, 0);
    assert.equal(early.cache, 0);
    cancellation[stage] = { normal, early };
  }
  const trials = [];
  for (const pause of [0, 125]) {
    const pairs = { dispatch: [], control: [] };
    for (let i = 0; i < 8; i++) {
      const order = i % 2 ? [1, 0] : [0, 1];
      for (const group of i % 4 < 2 ? ["dispatch", "control"] : ["control", "dispatch"]) {
        const arms = ["normal", group === "dispatch" ? "early" : "normal"];
        const samples = [];
        for (const index of order) samples[index] = await run(arms[index], i, pause);
        assert.deepEqual(samples[0].proof, samples[1].proof);
        pairs[group].push({ order, samples: samples.map(({ open, warm }) => ({ open, warm })) });
      }
    }
    const summarize = (group) => ({
      open: [0, 1].map(index => stats(group.map(({ samples }) => samples[index].open))),
      warm: [0, 1].map(index => stats(group.flatMap(({ samples }) => samples[index].warm))),
      secondArmFaster: group.reduce((count, { samples: [a, b] }) => count + b.warm.filter((n, i) => n < a.warm[i]).length, 0),
      byOrder: [[0, 1], [1, 0]].map(order => [0, 1].map(index =>
        stats(group.filter(pair => pair.order[0] === order[0]).flatMap(({ samples }) => samples[index].warm)))),
    });
    trials.push({ pause, dispatch: summarize(pairs.dispatch), control: summarize(pairs.control), pairs });
  }
  return { machine: { cpu: cpus()[0]?.model, availableCpus: availableParallelism(), node: process.version },
    exactEvidenceParity: true, cancellation, trials };
}

const [, , mode, arm, batch, pause, cancelAt] = process.argv;
console.log(JSON.stringify(mode === "--child"
  ? await child(arm, Number(batch), Number(pause), cancelAt)
  : await compare(), null, 2));
