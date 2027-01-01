import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { availableParallelism, cpus, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(import.meta.url);
const repo = fileURLToPath(new URL("../", import.meta.url));
const importFrom = (cwd, path) => import(pathToFileURL(join(cwd, "src/engine", path)).href);
const capture = (cwd, file, args, options = {}) => execFileSync(file, args, {
  cwd, encoding: "utf8", stdio: "pipe", ...options,
}).trim();
const stats = (values) => {
  const xs = values.toSorted((a, b) => a - b);
  return [xs[Math.ceil(xs.length * .5) - 1], xs[Math.ceil(xs.length * .95) - 1],
    xs.reduce((a, b) => a + b, 0) / xs.length].map(x => Number(x.toFixed(3)));
};

async function startup(runtime) {
  const { Workspace } = await importFrom(process.cwd(), "workspace.ts");
  const now = performance.now();
  const ws = await Workspace.open(runtime);
  const { commit, baselineCommit, ...status } = await ws.getMainWorkspaceStatus();
  const first = await ws.runBuiltInVariant(1);
  const elapsed = performance.now() - now;
  assert.equal(commit, baselineCommit);
  assert.ok(first.mainUntouched && first.results.length === 3);
  assert.ok(first.results.every(r => r.step === "done" && r.strategy === "virtual"));
  return { elapsed, proof: { status, results: first.results.map(({ diagnostics, delta, tests }) => ({ diagnostics, delta, tests })) } };
}

async function compare(root) {
  const loadBefore = loadavg();
  const sourceCommit = capture(repo, "git", ["rev-parse", "--verify", (process.argv[2] ?? "HEAD") + "^{commit}"]);
  const tar = join(root, "source.tar");
  capture(repo, "git", ["archive", "--output", tar, sourceCommit]);
  const paths = await Promise.all(["current", "prototype"].map(async arm => {
    const cwd = join(root, arm);
    await mkdir(cwd);
    capture(cwd, "tar", ["-xf", tar]);
    await symlink(join(repo, "node_modules"), join(cwd, "node_modules"), "junction");
    const path = join(cwd, "src/engine/workspace.ts");
    if (arm === "prototype") {
      const source = await readFile(path, "utf8");
      const before = `    const [status, commit, subject, body] = await Promise.all([
      this.worktreeStatus(), git(["rev-parse", "HEAD"], this.main),
      git(["log", "-1", ...logOptions, "--format=%s", "HEAD", "--"], this.main),
      git(["log", "-1", ...logOptions, "--format=%b", "HEAD", "--"], this.main),
    ]);`;
      const after = `    const [status, commit, message] = await Promise.all([
      this.worktreeStatus(), git(["rev-parse", "HEAD"], this.main),
      git(["log", "-1", ...logOptions, "--format=%s%x00%b", "HEAD", "--"], this.main),
    ]);
    const separator = message.indexOf("\\0");
    if (separator < 0) throw new Error("Invalid commit metadata");
    const subject = message.slice(0, separator).trim();
    const body = message.slice(separator + 1).trim();`;
      assert.equal(source.split(before).length, 2);
      await writeFile(path, source.replace(before, after));
    }
    return cwd;
  }));
  const raw = {};
  const ws = await Promise.all(paths.map(async path => {
    const { Workspace } = await importFrom(path, "workspace.ts");
    return Workspace.open(join(root, "warm"));
  }));
  const pair = async (index, run) => {
    const order = index % 2 ? [1, 0] : [0, 1];
    const rows = [];
    for (const arm of order) rows[arm] = await run(arm);
    assert.deepEqual(rows[0].proof, rows[1].proof);
    return { order, current: rows[0].elapsed, prototype: rows[1].elapsed };
  };
  const warm = async (label, count) => {
    raw[label] = [];
    for (let i = 0; i < count; i++) raw[label].push(await pair(i, async arm => {
      const start = performance.now();
      const proof = await ws[arm].getMainWorkspaceStatus();
      return { proof, elapsed: performance.now() - start };
    }));
  };
  await warm("baseline 1", 30);
  await warm("baseline 2", 30);
  const [candidate] = ws[0].select(["b"]);
  await ws[0].promoteCandidate(candidate, await ws[0].runCandidates([candidate]), { force: true });
  assert.ok((await ws[0].getMainWorkspaceStatus()).promotedWithIssues);
  await ws[1].getMainWorkspaceStatus();
  await warm("promoted 1", 30);
  await warm("promoted 2", 30);
  await writeFile(join(ws[0].main, "audit-untracked"), "");
  await warm("dirty", 1);
  raw.startup = [];
  for (let i = 0; i < 20; i++) raw.startup.push(await pair(i, arm =>
    JSON.parse(capture(paths[arm], process.execPath, [script, "--child", join(root, `trial-${i}-${arm}`)]))));

  const { git } = await importFrom(paths[0], "checks.ts");
  const main = join(root, "metadata");
  await mkdir(main);
  const fixture = (...args) => git(args, main);
  await fixture("init", "--template=", "-b", "main");
  const options = ["-c", "user.name=Audit", "-c", "user.email=audit@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false"];
  const log = (format) => fixture("log", "-1", "--no-show-signature", "--no-notes", "--no-decorate",
    "--encoding=UTF-8", "--no-color", "--format=" + format, "HEAD", "--");
  const outcomes = async () => {
    const summarize = (result) => result.status === "fulfilled" ? result.value : result.reason.message;
    const results = await Promise.allSettled([fixture("rev-parse", "HEAD"), log("%s"), log("%b"), log("%s%x00%b")]);
    return results.map(summarize);
  };
  const edges = { unborn: await outcomes() };
  const same = async (label) => {
    const [, subject, body, combined] = await outcomes();
    assert.deepEqual(combined.split("\0").map(field => field.trim()), [subject, body]);
    edges[label] = [subject, body];
  };
  await fixture(...options, "commit", "--allow-empty", "--allow-empty-message", "-m", "");
  await same("empty root");
  const first = await fixture("rev-parse", "HEAD");
  await fixture(...options, "commit", "--allow-empty", "-m", "Promote sample", "-m", "custom\n\nPromoted-with-issues: yes\nthird line");
  await same("multiline body");
  await fixture(...options, "checkout", "--detach", first);
  await same("detached HEAD");
  const message = join(root, "latin1");
  await writeFile(message, Buffer.from("Caf\xe9\n\nPremi\xe8re ligne\n", "latin1"));
  await fixture(...options, "-c", "i18n.commitEncoding=ISO-8859-1", "commit", "--allow-empty", "-F", message);
  await same("non-UTF-8 commit");
  assert.deepEqual(edges["non-UTF-8 commit"], ["Café", "Première ligne"]);
  await fixture("branch", "side");
  await fixture(...options, "checkout", "main");
  await fixture(...options, "merge", "--no-ff", "-m", "Merge side", "side");
  await same("merge");
  const missing = "1".repeat(first.length);
  await writeFile(join(main, ".git", "refs", "heads", "missing"), missing + "\n");
  await fixture("symbolic-ref", "HEAD", "refs/heads/missing");
  edges.missingObject = await outcomes();
  for (const edge of [edges.unborn, edges.missingObject]) {
    assert.equal(edge[1], edge[2]);
    assert.equal(edge[1], edge[3]);
  }
  const metrics = Object.fromEntries(Object.entries(raw).map(([label, rows]) =>
    [label, { current: stats(rows.map(x => x.current)), prototype: stats(rows.map(x => x.prototype)),
      wins: rows.filter(x => x.prototype < x.current).length, pairs: rows.length }]));
  return { sourceCommit, host: { cpu: cpus()[0]?.model, availableCpus: availableParallelism(), node: process.version,
    loadBefore, loadAfter: loadavg() }, metrics, edges, raw };
}

if (process.argv[2] === "--child") console.log(JSON.stringify(await startup(process.argv[3])));
else {
  const root = await mkdtemp(join(tmpdir(), "shadowlsp-status-log-"));
  try { console.log(JSON.stringify(await compare(root), null, 2)); }
  finally { await rm(root, { recursive: true, force: true }); }
}
