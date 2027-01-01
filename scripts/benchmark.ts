import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { availableParallelism, cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";
import { Workspace } from "../src/engine/workspace.ts";
import type { CandidateEvent } from "../src/engine/workspace.ts";

const runs = Number(process.env.SHADOWLSP_BENCH_RUNS ?? 12);
const repeats = Number(process.env.SHADOWLSP_BENCH_REPEATS ?? 3);
const freshIdleMs = Number(process.env.SHADOWLSP_BENCH_IDLE_MS ?? 0);
assert.ok(Number.isSafeInteger(runs) && runs > 0 && Number.isSafeInteger(repeats) && repeats > 0, "Benchmark runs and repeats must be positive integers");
assert.ok(Number.isSafeInteger(freshIdleMs) && freshIdleMs >= 0 && freshIdleMs <= 60_000, "Benchmark idle milliseconds must be between 0 and 60000");
const exec = promisify(execFile);
const round = (n: number) => Number(n.toFixed(3));
const modes = ["legacy", "default", "memoized replay", "docker"] as const;
type Mode = typeof modes[number];

function stats(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
  const fence = percentile(.75) + 1.5 * (percentile(.75) - percentile(.25));
  return {
    min: round(sorted[0]), p50: round(percentile(.50)), p95: round(percentile(.95)),
    mean: round(sorted.reduce((a, b) => a + b, 0) / sorted.length), max: round(sorted.at(-1)!),
    highOutlierFence: round(fence), highOutliers: values.filter((value) => value > fence).map(round),
  };
}

async function run(mode: Mode, repeat: number) {
  const root = await mkdtemp(join(tmpdir(), "shadowlsp-bench-"));
  try {
    const openStart = performance.now();
    const workspace = await Workspace.open(root, mode === "legacy" ? "legacy" : "default");
    const openMs = round(performance.now() - openStart);
    const baseline = (await workspace.getMainWorkspaceStatus()).baselineDiagnostics;
    const candidates = mode === "docker" ? workspace.select([], workspace.candidates[0].patch) : workspace.candidates;
    const samples = [];
    const proof = [];
    let startupToFirstResultMs = 0;
    for (let i = 0; i <= runs; i++) {
      if (i && freshIdleMs && (mode === "legacy" || mode === "default")) await delay(freshIdleMs);
      let queuedAt = 0;
      let doneAt = 0;
      const emit = ({ step }: CandidateEvent) => {
        if (step === "queued" && !queuedAt) queuedAt = performance.now();
        if (step === "done") doneAt = performance.now();
      };
      const start = performance.now();
      const result = await (mode === "legacy" || mode === "default"
        ? workspace.runBuiltInVariant(repeat * (runs + 1) + i + 1, emit)
        : workspace.runCandidates(candidates, emit));
      const end = performance.now();
      if (!i) startupToFirstResultMs = round(end - openStart);
      assert.ok(result.mainUntouched && result.results.every((item) => item.step === "done" && !item.cleanupWarning), JSON.stringify(result));
      assert.ok(result.results.every(({ strategy, timings, tests }) =>
        strategy === (mode === "default" || mode === "memoized replay" && !i ? "virtual" : mode === "memoized replay" ? "cached" : undefined)
        && (strategy === "cached" || timings?.lspMs !== undefined && timings.testMs !== undefined)
        && tests?.cases.length === 5), "Unexpected runner fallback or incomplete checks");
      proof.push(result.results.map(({ candidateId, diagnostics, tests, delta }) => ({ candidateId, diagnostics, tests, delta })));
      if (mode === "memoized replay" || mode === "docker") assert.deepEqual(proof.at(-1), proof[0]);
      samples.push({
        wall: round(end - start), beforeQueued: round(queuedAt - start), afterDone: round(end - doneAt),
        candidatePhases: result.results.map(({ timings }) => timings),
      });
    }
    return { openMs, startupToFirstResultMs, samples, proof, baseline, workerReserve: workspace.getWorkerReserveStats() };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function child(mode: Mode, repeat: number): Promise<Awaited<ReturnType<typeof run>>> {
  const { stdout } = await exec(process.execPath, [fileURLToPath(import.meta.url), mode, String(repeat)], { maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(stdout);
}

async function main() {
  let sourceCommit: string | null = null;
  const root = fileURLToPath(new URL("../", import.meta.url));
  try {
    await readFile(join(root, ".git", "HEAD")).catch(() => readFile(join(root, ".git")));
    sourceCommit = (await exec("git", ["rev-parse", "--verify", "HEAD"], { cwd: root })).stdout.trim();
  } catch {
    // Source archives can run benchmarks without Git metadata.
  }
  const environment = {
    node: process.version, npm: process.env.npm_config_user_agent?.match(/\bnpm\/(\S+)/)?.[1],
    typescript: ts.version, git: execFileSync("git", ["--version"], { encoding: "utf8" }).trim(),
    platform: platform(), kernel: release(), arch: process.arch,
    os: /^PRETTY_NAME="?([^"\n]+)"?$/m.exec(await readFile("/etc/os-release", "utf8").catch(() => ""))?.[1],
    cpu: cpus()[0]?.model, logicalCpus: cpus().length, availableParallelism: availableParallelism(), ramBytes: totalmem(),
    repeats, runsPerRepeat: runs, freshIdleMs,
  };
  const fresh = { legacy: [], default: [] } as Record<"legacy" | "default", Awaited<ReturnType<typeof child>>[]>;
  const replay = [];
  const docker = [];
  for (let repeat = 0; repeat < repeats; repeat++) {
    const order = repeat % 2 ? ["default", "legacy"] as const : ["legacy", "default"] as const;
    for (const mode of order) fresh[mode].push(await child(mode, repeat));
    assert.deepEqual(fresh.default[repeat].baseline, fresh.legacy[repeat].baseline);
    assert.deepEqual(fresh.default[repeat].proof, fresh.legacy[repeat].proof);
    replay.push(await child("memoized replay", repeat));
    if (process.env.SHADOWLSP_BENCH_DOCKER === "1") docker.push(await child("docker", repeat));
  }
  const describe = (series: Awaited<ReturnType<typeof child>>[]) => {
    const warm = series.flatMap(({ samples }) => samples.slice(1));
    return {
      openingMs: stats(series.map(({ openMs }) => openMs)),
      firstValidationMs: stats(series.map(({ samples }) => samples[0].wall)),
      startupToFirstResultMs: stats(series.map(({ startupToFirstResultMs }) => startupToFirstResultMs)),
      warmWallMs: stats(warm.map(({ wall }) => wall)),
      warmOuterWindowsMs: stats(warm.map(({ beforeQueued, afterDone }) => beforeQueued + afterDone)),
      batches: series.map(({ openMs, startupToFirstResultMs, samples, workerReserve }) => ({
        openMs, startupToFirstResultMs, warmWallMs: stats(samples.slice(1).map(({ wall }) => wall)), workerReserve, samples,
      })),
    };
  };
  const legacy = describe(fresh.legacy);
  const optimized = describe(fresh.default);
  const pairedBatchP50Speedups = legacy.batches.map(({ warmWallMs }, index) => round(warmWallMs.p50 / optimized.batches[index].warmWallMs.p50));
  const measurementHost = `${environment.cpu ?? "unidentified CPU"}, ${environment.availableParallelism} available logical CPUs`;
  const sandbox = docker.length ? {
    engine: (await exec("docker", ["version", "--format", "{{.Server.Version}}"])).stdout.trim(),
    imageId: (await exec("docker", ["image", "inspect", "--format", "{{.Id}}", "node:24-bookworm-slim"])).stdout.trim(),
    ...describe(docker),
  } : undefined;
  console.log(JSON.stringify({
    sourceCommit, environment, units: "ms", outlierPolicy: "Flag values above Q3 + 1.5 IQR; retain all samples in every statistic.",
    equalWorkFreshPatches: {
      legacy, optimized, exactEvidenceParity: true, pairedBatchP50Speedups,
      speedupScope: `Measured only on this host (${measurementHost}) with ${freshIdleMs} ms between requests. Each ratio is that batch's legacy warm p50 divided by its optimized warm p50.`,
    },
    "memoized replay": describe(replay), docker: sandbox,
  }, null, 2));
}

const mode = modes.find((item) => item === process.argv[2]);
if (mode) console.log(JSON.stringify(await run(mode, Number(process.argv[3]))));
else await main();
