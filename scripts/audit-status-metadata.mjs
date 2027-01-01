import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const root = mkdtempSync(join(tmpdir(), "shadowlsp-status-metadata-"));
const git = (args, input) => execFileSync("git", args, {
  cwd: root, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"],
}).trim();
const log = (format) => git(["log", "-1", "--format=" + format]);
const separate = () => [git(["rev-parse", "HEAD"]), log("%s"), log("%b")];
const combined = () => {
  const [commit, subject, body] = git(["log", "-1", "--format=%H%x00%s%x00%b", "HEAD", "--"])
    .split("\0").map((field) => field.trim());
  assert.ok(commit && subject !== undefined && body !== undefined, "Incomplete commit metadata");
  return [commit, subject, body];
};
const same = (label) => {
  assert.deepEqual(combined(), separate(), label);
  console.log(label + ": exact metadata parity");
};
const error = (read) => {
  try { read(); } catch (cause) {
    assert.notEqual(cause.status, 0);
    return { code: cause.status, stderr: cause.stderr?.trim() };
  }
  assert.fail("Read unexpectedly succeeded");
};

function edgeCases() {
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Audit"]);
  git(["config", "user.email", "audit@example.invalid"]);
  git(["config", "commit.gpgSign", "false"]);
  console.log(JSON.stringify({ unborn: { separate: error(separate), combined: error(combined) } }));
  git(["commit", "--allow-empty", "--allow-empty-message", "-m", ""]);
  same("root commit with empty message");
  const rootCommit = git(["rev-parse", "HEAD"]);
  git(["commit", "--allow-empty", "-m", "Promote sample", "-m", "custom\n\nPromoted-with-issues: yes\nthird line"]);
  same("multi-line body");
  const mainCommit = git(["rev-parse", "HEAD"]);
  git(["switch", "--detach", rootCommit]);
  same("detached HEAD");
  writeFileSync(join(root, "message"), Buffer.from("Caf\xe9\n\nPremi\xe8re ligne\n", "latin1"));
  git(["-c", "i18n.commitEncoding=ISO-8859-1", "commit", "--allow-empty", "-F", "message"]);
  git(["config", "i18n.logOutputEncoding", "UTF-8"]);
  same("non-UTF-8 commit transcoded to UTF-8");
  assert.deepEqual(combined().slice(1), ["Café", "Première ligne"]);
  git(["config", "i18n.logOutputEncoding", "ISO-8859-1"]);
  same("non-UTF-8 commit with non-UTF-8 output");
  git(["config", "i18n.logOutputEncoding", "UTF-8"]);
  git(["branch", "side"]);
  git(["switch", "main"]);
  git(["merge", "--no-ff", "-m", "Merge side", "side"]);
  assert.equal(git(["rev-parse", "HEAD^1"]), mainCommit);
  same("merge commit");
  writeFileSync(join(root, ".git", "refs", "heads", "missing"), "1".repeat(mainCommit.length) + "\n");
  git(["symbolic-ref", "HEAD", "refs/heads/missing"]);
  console.log(JSON.stringify({ missingObject: { separate: error(separate), combined: error(combined) } }));
}

async function timingChild() {
  const { Workspace } = await import(pathToFileURL(join(process.cwd(), "src/engine/workspace.ts")).href);
  const stable = ({ commit, baselineCommit, ...rest }) => ({ ...rest, atBaseline: commit === baselineCommit });
  const start = performance.now();
  const ws = await Workspace.open(root, "default");
  const opened = performance.now();
  const status = await ws.getMainWorkspaceStatus();
  const ready = performance.now();
  const first = await ws.runBuiltInVariant(1);
  const done = performance.now();
  assert.equal(first.mainUntouched, true);
  assert.equal(first.results.length, 3);
  assert.ok(first.results.every(r => r.step === "done" && r.strategy === "virtual" && !r.cleanupWarning && r.tests?.cases.length === 5));
  const times = { open: opened - start, status: ready - opened, first: done - ready, startup: done - start, warmStatus: [] };
  const proof = { status: stable(status), evidence: first.results.map(({ candidateId, diagnostics, delta, tests }) =>
    ({ candidateId, diagnostics, delta, tests })) };
  for (let i = 0; i < 12; i++) {
    const t = performance.now();
    const again = await ws.getMainWorkspaceStatus();
    times.warmStatus.push(performance.now() - t);
    assert.deepEqual(again, status);
  }
  if (process.argv[3] === "0") {
    const path = join(ws.main, "audit-untracked");
    writeFileSync(path, "test");
    proof.dirty = stable(await ws.getMainWorkspaceStatus());
    assert.equal(proof.dirty.clean, false);
    rmSync(path);
    const [candidate] = ws.select(["a"]);
    await ws.promoteCandidate(candidate, await ws.runCandidates([candidate]));
    proof.promoted = stable(await ws.getMainWorkspaceStatus());
    assert.equal(proof.promoted.promoted, candidate.name);
  }
  return { proof, times };
}

async function timing() {
  const exec = promisify(execFile);
  const script = fileURLToPath(import.meta.url);
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const archive = join(root, "main.tar");
  await exec("git", ["archive", "--output", archive, "bb4c995"], { cwd: repo });
  const arms = ["separate", "combined"];
  const paths = await Promise.all(arms.map(async (arm) => {
    const cwd = join(root, arm);
    mkdirSync(cwd);
    await exec("tar", ["-xf", archive, "-C", cwd]);
    assert.deepEqual(readFileSync(join(cwd, "package-lock.json")), readFileSync(join(repo, "package-lock.json")));
    symlinkSync(join(repo, "node_modules"), join(cwd, "node_modules"), "junction");
    if (arm === "combined") {
      const path = join(cwd, "src/engine/workspace.ts");
      const old = readFileSync(path, "utf8");
      const original = /    const \[status, commit, subject, body\] = await Promise\.all\(\[\n[\s\S]*?\n    \]\);/g;
      assert.equal([...old.matchAll(original)].length, 1);
      writeFileSync(path, old.replace(original, `    const [status, metadata] = await Promise.all([
      this.worktreeStatus(), git(["log", "-1", "--format=%H%x00%s%x00%b", "HEAD", "--"], this.main),
    ]);
    const [commit, subject, body] = metadata.split("\\0").map(field => field.trim());
    if (!commit || subject === undefined || body === undefined) throw new Error("Incomplete commit metadata");`));
    }
    return cwd;
  }));
  const pairs = [];
  for (let i = 0; i < 16; i++) {
    const order = i % 2 ? [1, 0] : [0, 1];
    const results = [];
    for (const arm of order) {
      const { stdout } = await exec(process.execPath, [script, "--child", String(i)], { cwd: paths[arm], timeout: 30_000 });
      results[arm] = JSON.parse(stdout);
    }
    assert.deepEqual(results[0].proof, results[1].proof);
    pairs.push({ order, separate: results[0].times, combined: results[1].times });
  }
  const metrics = Object.fromEntries(Object.keys(pairs[0].separate).map(phase => [phase, Object.fromEntries(arms.map(arm => {
    const values = pairs.flatMap(pair => pair[arm][phase]).sort((a, b) => a - b);
    const q = p => values[Math.ceil(values.length * p) - 1];
    return [arm, [q(.5), q(.95), values.reduce((a, b) => a + b, 0) / values.length].map(n => +n.toFixed(3))];
  }))]));
  return { machine: { cpu: cpus()[0]?.model, availableCpus: availableParallelism(), node: process.version },
    exactParity: true, pairCount: pairs.length, metrics, pairs };
}

try {
  if (process.argv[2] === "--child") console.log(JSON.stringify(await timingChild()));
  else if (process.argv[2] === "--timing") console.log(JSON.stringify(await timing(), null, 2));
  else edgeCases();
} finally {
  rmSync(root, { recursive: true, force: true });
}
