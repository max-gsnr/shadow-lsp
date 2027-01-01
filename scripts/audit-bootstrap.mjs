import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { availableParallelism, cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(childProcess.execFile);
const repo = fileURLToPath(new URL("../", import.meta.url));
const script = fileURLToPath(import.meta.url);
const phases = ["open", "status", "first", "startup"];

async function child(runtime) {
  const calls = [];
  const original = childProcess.execFile;
  childProcess.execFile = function (file, args, ...rest) {
    if (file === "git") calls.push(args);
    return original.call(this, file, args, ...rest);
  };
  syncBuiltinESMExports();
  const { Workspace } = await import(pathToFileURL(join(process.cwd(), "src/engine/workspace.ts")));
  const start = performance.now();
  const ws = await Workspace.open(runtime, "default");
  const opened = performance.now();
  const openCalls = calls.splice(0).length;
  const status = await ws.getMainWorkspaceStatus();
  const ready = performance.now();
  const first = await ws.runBuiltInVariant(1);
  const done = performance.now();
  const firstCalls = calls.slice();
  assert.equal(first.mainUntouched, true);
  assert.ok(first.results.length === 3 && first.results.every(r => r.strategy === "virtual" && r.step === "done" && !r.cleanupWarning));
  const reopened = await Workspace.open(runtime, "default");
  assert.deepEqual(await reopened.getMainWorkspaceStatus(), status);
  const { commit, baselineCommit, ...stableStatus } = status;
  assert.equal(commit, baselineCommit);
  assert.equal(commit.length, 64);
  return {
    openCalls, firstCalls, times: { open: opened - start, status: ready - opened, first: done - ready, startup: done - start },
    proof: { status: stableStatus, evidence: first.results.map(({ candidateId, diagnostics, delta, tests }) => ({ candidateId, diagnostics, delta, tests })) },
  };
}

async function compare() {
  const root = await mkdtemp(join(tmpdir(), "shadowlsp-bootstrap-study-"));
  try {
    const sourceCommit = (await exec("git", ["rev-parse", "--verify", "HEAD"], { cwd: repo })).stdout.trim();
    const archive = join(root, "source.tar");
    await exec("git", ["archive", "--output", archive, sourceCommit], { cwd: repo });
    const paths = await Promise.all(["current", "prototype"].map(async (arm) => {
      const cwd = join(root, arm);
      await mkdir(cwd);
      await exec("tar", ["-xf", archive, "-C", cwd]);
      assert.deepEqual(await readFile(join(cwd, "package-lock.json")), await readFile(join(repo, "package-lock.json")));
      await symlink(join(repo, "node_modules"), join(cwd, "node_modules"), "junction");
      const path = join(cwd, "src/engine/workspace.ts");
      if (arm === "prototype") {
        const source = await readFile(path, "utf8");
        const init = '      await git(["init", "--template=", "-b", "main"], main);';
        assert.equal(source.split(init).length, 2);
        await writeFile(path, source.replace(init, init + `
      await cp(template, main, { recursive: true });
      await normalizeFixtureLineEndings(main);
      await git(["-c", "core.autocrlf=false", "-c", "core.safecrlf=false", "add", "--force", "--", ...fixturePaths], main);
      await Workspace.commit(main, baselineSubject);
      const oid = await git(["rev-parse", "--verify", "HEAD^{commit}"], main);
      if (!await readVerifiedFixture(template, main, oid)) {
        throw new Error("The generated baseline commit does not match the shipped fixture manifest");
      }
      await git([...unsigned, "tag", baselineTag, oid], main);
      return oid;`));
      }
      return cwd;
    }));
    const system = join(root, "system-config");
    const global = join(root, "global-config");
    const template = join(root, "template");
    const excludes = join(root, "excludes");
    await mkdir(template);
    await writeFile(excludes, "*.mjs\n");
    await writeFile(global, `[core]\n excludesFile = ${excludes}\n autocrlf = true\n[commit]\n gpgSign = true\n[tag]\n gpgSign = true\n`);
    await writeFile(system, `[init]\n templateDir = ${template}\n defaultObjectFormat = sha256\n[status]\n showUntrackedFiles = no\n`);
    const env = { ...process.env, GIT_CONFIG_SYSTEM: system, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "0" };
    const raw = [];
    for (let i = 0; i < 20; i++) {
      const order = i % 2 ? [1, 0] : [0, 1];
      const rows = [];
      for (const arm of order) {
        const { stdout } = await exec(process.execPath, [script, "--child", join(root, `trial-${i}-${arm}`)], {
          cwd: paths[arm], env, timeout: 30_000,
        });
        rows[arm] = JSON.parse(stdout);
      }
      assert.deepEqual(rows[0].proof, rows[1].proof);
      assert.deepEqual(rows[0].firstCalls, rows[1].firstCalls);
      assert.equal(rows[0].openCalls - rows[1].openCalls, 4);
      raw.push({ order, openCalls: rows.map(row => row.openCalls), current: rows[0].times, prototype: rows[1].times });
    }
    const stats = (values) => {
      const a = values.toSorted((x, y) => x - y);
      return [a[Math.ceil(a.length * .5) - 1], a[Math.ceil(a.length * .95) - 1],
        a.reduce((x, y) => x + y, 0) / a.length].map(n => +n.toFixed(3));
    };
    const metrics = Object.fromEntries(phases.map(phase => [phase, ["current", "prototype"].map(
      arm => stats(raw.map(pair => pair[arm][phase])),
    )]));
    console.log(JSON.stringify({
      sourceCommit, host: { cpu: cpus()[0]?.model, availableCpus: availableParallelism(), node: process.version },
      pairs: raw.length, exactParity: true, startupWins: raw.filter(pair => pair.prototype.startup < pair.current.startup).length,
      metrics, raw,
    }, null, 2));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--child") console.log(JSON.stringify(await child(process.argv[3])));
else await compare();
