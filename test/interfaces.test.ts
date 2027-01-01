import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { git, projectRoot } from "../src/engine/checks.ts";
import { Workspace } from "../src/engine/workspace.ts";

async function createRuntime(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "shadowlsp-interface-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function start(t: TestContext, runtime: string, script: string, args: string[] = [], overrides: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, SHADOWLSP_RUNTIME: runtime, ...overrides };
  delete env.NODE_TEST_CONTEXT;
  delete env.SHADOWLSP_API_TOKEN;
  const child = spawn(process.execPath, [script, ...args], { cwd: projectRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill());
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const result = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr }));
  return { child, result, stdout: () => stdout };
}

async function until<T>(read: () => Promise<T | undefined>) {
  for (let i = 0; i < 400; i++) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(25);
  }
  throw new Error("Timed out waiting for the process");
}

test("idle trusted workers do not hold a CLI process open", async (t) => {
  const runtime = await createRuntime(t);
  const check = [
    'import assert from "node:assert/strict";',
    'import { Workspace } from "./src/engine/workspace.ts";',
    'const workspace = await Workspace.open(undefined, "default");',
    'await workspace.resetMainWorkspace();',
    'assert.equal(workspace.getWorkerReserveStats()?.idle, 3);',
    'assert.ok(!process.getActiveResourcesInfo().includes("MessagePort"));',
  ].join("\n");
  const result = await start(t, runtime, "--input-type=module", ["-e", check]).result;
  assert.equal(result.code, 0, result.stderr);
});

test("CLI reset initializes an empty runtime, sweeps orphans, and refuses a dirty workspace", async (t) => {
  const runtime = await createRuntime(t);
  const reset = () => start(t, runtime, "src/cli.ts", ["--reset"]).result;
  const first = await reset();
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /^Baseline restored: [a-f0-9]{8}$/m);
  const repo = join(runtime, "sample-repo");
  assert.equal(await git(["rev-parse", "HEAD"], repo), await git(["rev-parse", "shadowlsp-baseline"], repo));

  const orphan = join(runtime, "run-abcdef");
  await mkdir(orphan);
  await git(["worktree", "add", "--detach", join(orphan, "checkout"), "HEAD"], repo);
  const clean = await reset();
  assert.equal(clean.code, 0, clean.stderr);
  await assert.rejects(access(orphan), { code: "ENOENT" });

  const dirtyFile = join(repo, "uncommitted.txt");
  await writeFile(dirtyFile, "keep me");
  const dirty = await reset();
  assert.equal(dirty.code, 1);
  assert.match(dirty.stderr, /Move or restore uncommitted files/);
  await access(dirtyFile);
});

test("the HTTP API recovers after oversized and unavailable-sandbox requests", async (t) => {
  const runtime = await createRuntime(t);
  const server = start(t, runtime, "src/server.ts", [], { PORT: "0", HOST: "127.0.0.1", DOCKER_HOST: "unix://" + join(runtime, "unavailable.sock") });
  const port = await until(async () => /127\.0\.0\.1:(\d+)/.exec(server.stdout())?.[1]);
  const base = "http://127.0.0.1:" + port;
  const post = (path: string, value: unknown) => fetch(base + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
  });

  const big = await post("/api/runs", { customPatch: "x".repeat(2_700_000) });
  assert.equal(big.status, 413);
  assert.match((await big.json()).error, /32 KiB/);
  const metadata = await (await fetch(base + "/api/status")).json();
  assert.equal(metadata.untouched, true);
  assert.equal(metadata.customPatch.available, false);
  assert.equal((await fetch(base + "/favicon.ico")).status, 204);
  const readFiles = async () => {
    const response = await fetch(base + "/api/workspace/files");
    assert.equal(response.status, 200);
    return response.json();
  };
  const original = await readFiles();
  assert.equal(original.commit, metadata.commit);
  assert.deepEqual(original.files.map((file: { path: string }) => file.path), ["src/task-queue.ts", "test/task-queue.test.mjs"]);
  assert.match(original.files[0].content, /class TaskQueue/);
  assert.match(original.files[1].content, /rejects new tasks at capacity/);
  assert.ok(original.files.every((file: { content: string }) => file.content.endsWith("\n")));
  const invalid = await post("/api/runs", { customPatch: "x".repeat(32_769) });
  assert.equal(invalid.status, 400);
  const unavailable = await post("/api/runs", { customPatch: metadata.candidates[0].patch });
  assert.equal(unavailable.status, 503);
  assert.match((await unavailable.json()).error, /docker pull node:24-bookworm-slim/);

  const started = await post("/api/runs", { candidateIds: ["b"] });
  assert.equal(started.status, 202);
  const { runId } = await started.json();
  const events = await (await fetch(base + "/api/runs/" + runId + "/stream")).text();
  assert.match(events, /"mainUntouched":true/);
  assert.match(events, /"detail":"Expected undefined \/ received null"/);
  assert.doesNotMatch(events, /operator:|stack:|\+ null|- undefined/);
  const promotion = "/api/runs/" + runId + "/promote/b";
  const refused = await post(promotion, {});
  assert.equal(refused.status, 409);
  await refused.json();
  const accepted = await post(promotion, { force: true });
  assert.equal(accepted.status, 200);
  const result = await accepted.json();
  assert.equal(result.workspace.promotedWithIssues, true);
  assert.equal(result.workspace.diagnostics.length, 2);
  assert.equal(result.workspace.baselineDiagnostics.length, 3);
  const promoted = await readFiles();
  assert.equal(promoted.commit, result.workspace.commit);
  assert.notEqual(promoted.files[0].content, original.files[0].content);
  assert.deepEqual(promoted.files[1], original.files[1]);
  const reset = await post("/api/reset", {});
  assert.equal(reset.status, 200);
  assert.equal((await reset.json()).diagnostics.length, 3);
  assert.deepEqual(await readFiles(), original);
});

test("three CLI validations share one runtime and competing promotions serialize", async (t) => {
  const runtime = await createRuntime(t);
  const cli = (...args: string[]) => start(t, runtime, "src/cli.ts", args).result;
  const jobs = await Promise.all([cli("run"), cli("run"), cli("run")]);
  for (const job of jobs) {
    assert.equal(job.code, 0, job.stderr);
    assert.match(job.stdout, /stayed clean and untouched/);
    assert.doesNotMatch(job.stderr, /cleanup|index\.lock/i);
  }
  const repo = join(runtime, "sample-repo");
  const baseline = await git(["rev-parse", "HEAD"], repo);
  const refused = await cli("--promote", "b");
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /TypeScript errors or failing tests/);
  assert.equal(await git(["rev-parse", "HEAD"], repo), baseline);

  const forced = await cli("--promote", "c", "--force");
  assert.equal(forced.code, 0, forced.stderr);
  assert.match(forced.stdout, /Promoted with issues/);
  assert.equal((await cli("--reset")).code, 0);
  const race = await Promise.all([cli("--promote", "a"), cli("--promote", "a")]);
  assert.deepEqual(race.map((item) => item.code).sort(), [0, 1], JSON.stringify(race));
  assert.doesNotMatch(race.map((item) => item.stderr).join("\n"), /index\.lock/);
  assert.equal((await git(["worktree", "list", "--porcelain"], repo)).match(/^worktree /gm)?.length, 1);
  assert.deepEqual((await readdir(runtime)).filter((name) => name.startsWith("run-")), []);
});

test("SIGINT and SIGTERM clean worktrees before the CLI exits", { skip: process.platform === "win32" }, async (t) => {
  const runtime = await createRuntime(t);
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    const run = start(t, runtime, "src/cli.ts", ["run"], { SHADOWLSP_LEGACY_RUNNER: "1" });
    await until(async () => {
      const entries = (await readdir(runtime)).filter((name) => name.startsWith("run-" + run.child.pid + "-"));
      if (entries.length !== 3) return;
      if ((await Promise.all(entries.map((name) => access(join(runtime, name, "checkout", ".git")).then(() => true, () => false)))).every(Boolean)) return true;
    });
    assert.equal(run.child.kill(signal), true);
    const result = await run.result;
    assert.equal(result.code, code, result.stderr);
    assert.match(result.stderr, /interrupted/);
    assert.deepEqual((await readdir(runtime)).filter((name) => name.startsWith("run-")), []);
  }
});

test("terminating the npm wrapper also cancels and cleans its CLI child", { skip: process.platform === "win32" || !process.env.npm_execpath }, async (t) => {
  const runtime = await createRuntime(t);
  const run = start(t, runtime, process.env.npm_execpath!, ["run", "cli", "--", "run"], { SHADOWLSP_LEGACY_RUNNER: "1" });
  await until(async () => {
    const entries = (await readdir(runtime)).filter((name) => name.startsWith("run-"));
    if (entries.length === 3 && (await Promise.all(entries.map((entry) => access(join(runtime, entry, "checkout", ".git")).then(() => true, () => false)))).every(Boolean)) return true;
  });
  assert.equal(run.child.kill("SIGTERM"), true);
  const result = await run.result;
  assert.match(result.stderr, /interrupted/);
  assert.deepEqual((await readdir(runtime)).filter((name) => name.startsWith("run-")), []);
});

test("reset and startup clean orphan worktrees but leave a live owner's directory alone", async (t) => {
  const runtime = await createRuntime(t);
  const workspace = await Workspace.open(runtime);
  const live = "run-" + process.pid + "-abcdef";
  await mkdir(join(runtime, live));
  async function createOrphan(name: string) {
    await mkdir(join(runtime, name));
    await git(["worktree", "add", "--detach", join(runtime, name, "checkout"), "HEAD"], workspace.main);
  }
  await createOrphan("run-2147483647-abcdef");
  await workspace.resetMainWorkspace();
  assert.deepEqual((await readdir(runtime)).filter((name) => name.startsWith("run-")), [live]);

  await createOrphan("run-uvwxyz");
  const lock = join(runtime, ".repo.lock");
  await mkdir(lock);
  const stale = new Date(Date.now() - 60_000);
  await utimes(lock, stale, stale);
  await Workspace.open(runtime);
  assert.deepEqual((await readdir(runtime)).filter((name) => name.startsWith("run-")), [live]);
  assert.equal((await git(["worktree", "list", "--porcelain"], workspace.main)).match(/^worktree /gm)?.length, 1);
});
