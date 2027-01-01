import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { availableParallelism, cpus, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const repo = fileURLToPath(new URL("../", import.meta.url));
const exec = promisify(execFile);
const mode = process.argv[2];

async function cold(root: string) {
  const source = pathToFileURL(join(process.cwd(), "src/engine/workspace.ts")).href;
  const { Workspace } = await import(source) as typeof import("../src/engine/workspace.ts");
  const start = performance.now();
  const workspace = await Workspace.open(root, "default");
  const opened = performance.now();
  const { baselineDiagnostics } = await workspace.getMainWorkspaceStatus();
  const ready = performance.now();
  const result = await workspace.runBuiltInVariant(1);
  const done = performance.now();
  assert.equal(result.mainUntouched, true);
  assert.ok(result.results.length === 3 && result.results.every(item =>
    item.step === "done" && item.strategy === "virtual" && !item.cleanupWarning && item.tests?.cases.length === 5));
  return {
    times: { open: opened - start, status: ready - opened, first: done - ready, startup: done - start },
    evidence: { baselineDiagnostics, candidates: result.results.map(({ candidateId, diagnostics, delta, tests }) => ({ candidateId, diagnostics, delta, tests })) },
  };
}

const round = (n: number) => +n.toFixed(3);
const percentile = (sorted: number[], p: number) => sorted[Math.ceil(sorted.length * p) - 1];
const p95 = (values: number[]) => percentile(values.toSorted((a, b) => a - b), .95);

function summarize(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return {
    min: round(sorted[0]), p50: round(percentile(sorted, .5)), p95: round(percentile(sorted, .95)),
    mean: round(values.reduce((a, b) => a + b, 0) / values.length), max: round(sorted.at(-1)!),
  };
}

type Times = Awaited<ReturnType<typeof cold>>["times"];

function pairedTailInterval(before: number[], after: number[]) {
  let state = 0xc01d2026;
  const differences = Array.from({ length: 10_000 }, () => {
    const indices = before.map(() => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor(state / 2 ** 32 * before.length);
    });
    return p95(indices.map(i => after[i])) - p95(indices.map(i => before[i]));
  }).sort((a, b) => a - b);
  return { lower: round(percentile(differences, .025)), upper: round(percentile(differences, .975)) };
}

async function compare() {
  const revisions = [mode ?? "a4a8d92", process.argv[3] ?? "ada3b51"];
  const count = Number(process.env.SHADOWLSP_COLD_PAIRS ?? 40);
  assert.ok(Number.isSafeInteger(count) && count >= 10, "Use at least 10 cold pairs");
  const root = await mkdtemp(join(tmpdir(), "shadowlsp-cold-"));
  try {
    const prepare = async (revision: string, index: number) => {
      const cwd = join(root, String(index));
      const archive = cwd + ".tar";
      const opts = { cwd: repo };
      const sha = (await exec("git", ["rev-parse", "--verify", revision + "^{commit}"], opts)).stdout.trim();
      await mkdir(cwd);
      await exec("git", ["archive", "--output", archive, sha], opts);
      await exec("tar", ["-xf", archive, "-C", cwd]);
      assert.deepEqual(await readFile(join(cwd, "package-lock.json")), await readFile(join(repo, "package-lock.json")));
      await symlink(join(repo, "node_modules"), join(cwd, "node_modules"), "junction");
      return { sha, cwd };
    };
    const arms = await Promise.all(revisions.map(prepare));
    const samples: { before: Times; after: Times; order: number[] }[] = [];
    for (let index = 0; index < count; index++) {
      const order = index % 2 ? [1, 0] : [0, 1];
      const pair = [];
      for (const arm of order) {
        const { stdout } = await exec(process.execPath, [fileURLToPath(import.meta.url), "--child", join(root, "trial-" + index + "-" + arm)], {
          cwd: arms[arm].cwd, timeout: 30_000,
        });
        pair[arm] = JSON.parse(stdout) as Awaited<ReturnType<typeof cold>>;
      }
      assert.deepEqual(pair[0].evidence, pair[1].evidence);
      samples.push({ before: pair[0].times, after: pair[1].times, order });
    }
    const phases = ["open", "status", "first", "startup"] as const;
    console.log(JSON.stringify({
      sourceCommit: (await exec("git", ["rev-parse", "--verify", "HEAD"], { cwd: repo })).stdout.trim(),
      machine: { cpu: cpus()[0]?.model, availableCpus: availableParallelism(), ramBytes: totalmem(), kernel: release(), node: process.version },
      before: arms[0].sha, after: arms[1].sha, pairs: count, exactEvidenceParity: true,
      unit: "ms", bootstrap: "10,000 paired resamples; 95% percentile interval for after minus before p95",
      metrics: Object.fromEntries(phases.map(phase => {
        const before = samples.map(s => s.before[phase]);
        const after = samples.map(s => s.after[phase]);
        return [phase, { before: summarize(before), after: summarize(after),
          deltaP95: round(p95(after) - p95(before)), deltaP95Interval: pairedTailInterval(before, after) }];
      })),
      samples,
    }, null, 2));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (mode === "--child") console.log(JSON.stringify(await cold(process.argv[3])));
else await compare();
