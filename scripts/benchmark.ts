import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { availableParallelism, cpus, platform, release, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";
import { Workspace } from "../src/engine/workspace.ts";
import type { CandidateEvent, ValidationMode } from "../src/engine/workspace.ts";

const iterations = Number(process.env.SHADOWLSP_BENCH_RUNS ?? 24);
if (!Number.isInteger(iterations) || iterations < 1) throw new Error("Set SHADOWLSP_BENCH_RUNS to a positive integer");
const exec = promisify(execFile);
const round = (n: number) => Number(n.toFixed(3));
const stats = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  return {
    p50: round(sorted[Math.ceil(sorted.length * .50) - 1]),
    p95: round(sorted[Math.ceil(sorted.length * .95) - 1]),
    mean: round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
  };
};

async function run(mode: ValidationMode, sandbox = false) {
  const directory = await mkdtemp(join(tmpdir(), "shadowlsp-bench-"));
  try {
    let time = performance.now();
    const workspace = await Workspace.open(directory, mode);
    const openMs = performance.now() - time;
    const baseline = (await workspace.getMainWorkspaceStatus()).baselineDiagnostics;
    const candidates = sandbox ? workspace.select([], workspace.candidates[0].patch) : workspace.candidates;
    const measurements = [];
    let evidence: unknown;
    let last: Awaited<ReturnType<Workspace["runCandidates"]>> | undefined;
    for (let i = 0; i <= iterations; i++) {
      let queuedAt = 0;
      let doneAt = 0;
      time = performance.now();
      const result = await workspace.runCandidates(candidates, ({ step }) => {
        if (step === "queued" && !queuedAt) queuedAt = performance.now();
        if (step === "done") doneAt = performance.now();
      });
      const end = performance.now();
      if (!result.mainUntouched || result.results.some((item) => item.step !== "done" || item.cleanupWarning)) {
        throw new Error(JSON.stringify(result));
      }
      if (!sandbox && ["virtual", "cache", "default"].includes(mode)) {
        assert.ok(result.results.every(({ strategy }) => strategy === (!i || mode === "virtual" ? "virtual" : "cached")), "Unexpected runner fallback");
      }
      const proof = result.results.map(({ candidateId, diagnostics, tests, delta }) => ({ candidateId, diagnostics, tests, delta }));
      if (i) assert.deepEqual(proof, evidence);
      else evidence = proof;
      const phases = result.results.map(({ timings }: CandidateEvent) => ({
        worktree: timings?.worktreeMs ?? 0, patch: timings?.patchMs ?? 0, diagnostics: timings?.lspMs ?? 0,
        tests: timings?.testMs ?? 0, cleanup: timings?.cleanupMs ?? 0,
      }));
      measurements.push({ wall: end - time, before: queuedAt - time, after: end - doneAt, phases });
      last = result;
    }
    const [cold, ...warm] = measurements;
    const phases = warm.flatMap((item) => item.phases);
    let mutation;
    if (last && !sandbox && (mode === "legacy" || mode === "default")) {
      time = performance.now();
      await workspace.promoteCandidate(candidates[0], last);
      const promoteMs = round(performance.now() - time);
      time = performance.now();
      await workspace.resetMainWorkspace();
      mutation = { promoteMs, resetMs: round(performance.now() - time) };
    }
    return {
      openMs: round(openMs),
      firstRunMs: round(cold.wall),
      warmWallMs: stats(warm.map((item) => item.wall)),
      beforeWorkMs: stats(warm.map((item) => item.before)),
      afterWorkMs: stats(warm.map((item) => item.after)),
      warmCandidatePhasesMs: Object.fromEntries(
        (["worktree", "patch", "diagnostics", "tests", "cleanup"] as const).map((key) => [key, stats(phases.map((phase) => phase[key]))]),
      ),
      rawWarmWallMs: warm.map(({ wall }) => round(wall)),
      mutation, baseline, evidence,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const environment = {
  node: process.version,
  typescript: ts.version,
  git: execFileSync("git", ["--version"], { encoding: "utf8" }).trim(),
  os: platform() + " " + release(),
  arch: process.arch,
  cpu: cpus()[0]?.model,
  availableParallelism: availableParallelism(),
  iterations,
};
const modes = ["legacy", "compiler", "virtual", "cache", "default"] as const;
const selected = process.env.SHADOWLSP_BENCH_MODE;
if (selected && !modes.some((mode) => mode === selected)) throw new Error("Unknown benchmark mode");

async function child(mode: ValidationMode | "docker"): Promise<Awaited<ReturnType<typeof run>>> {
  const result = await exec(process.execPath, [fileURLToPath(import.meta.url), mode], { maxBuffer: 1024 * 1024 });
  return JSON.parse(result.stdout);
}

async function main() {
  const builtIn: Record<string, unknown> = {};
  let reference;
  for (const mode of modes) {
    if (selected && mode !== selected) continue;
    const { baseline, evidence, ...timings } = await child(mode);
    if (reference) assert.deepEqual({ baseline, evidence }, reference);
    else reference = { baseline, evidence };
    builtIn[mode] = timings;
  }
  let docker;
  if (process.env.SHADOWLSP_BENCH_DOCKER === "1") {
    const { baseline, evidence, ...timings } = await child("docker");
    const empty = [];
    for (let i = 0; i <= iterations; i++) {
      const start = performance.now();
      await exec("docker", ["run", "--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL",
        "--security-opt=no-new-privileges", "--user=65534:65534", "--pids-limit=64", "--memory=256m", "--cpus=1",
        "node:24-bookworm-slim", "node", "-e", ""]);
      if (i) empty.push(performance.now() - start);
    }
    const version = await exec("docker", ["version", "--format", "{{.Server.Version}}"]);
    const image = await exec("docker", ["image", "inspect", "--format", "{{.Id}}", "node:24-bookworm-slim"]);
    docker = { ...timings, dockerVersion: version.stdout.trim(), imageId: image.stdout.trim(), emptyContainerMs: stats(empty) };
  }
  console.log(JSON.stringify({ environment, builtIn, ...(docker ? { docker } : {}) }, null, 2));
}

const mode = process.argv[2];
if (mode === "docker" || modes.some((item) => item === mode)) {
  console.log(JSON.stringify(await run(mode === "docker" ? "default" : mode as ValidationMode, mode === "docker")));
} else {
  await main();
}
