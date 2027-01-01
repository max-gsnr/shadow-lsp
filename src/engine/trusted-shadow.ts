import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { sourceFile } from "./candidates.ts";
import { command } from "./checks.ts";
import { virtualCompiler } from "./trusted-compiler.ts";
import { collectTrustedTestEvents, readTrustedTestResult } from "./trusted-test-result.ts";
import { TrustedWorkerPool } from "./trusted-worker-pool.ts";

const testFile = "test/task-queue.test.mjs";
const reviewedFiles = new Map([
  ["package.json", "748ef268b72fd946597268f78e463d970f65df06b1daf6b8ed14a5e45473ae94"],
  ["tsconfig.json", "b7aefb74c68de92b683cf2ae1456aa31e01e2e3a7a238db3721d07afd9f690fd"],
  [sourceFile, "eda86a3318121522ae3f1b6b9d8d1416c4346f7d8e32b487d4dfc126c715703a"],
  [testFile, "39b5ba8fb869f99120b6acf84e090c3f2cc651a3456a834b8e947cd0c53b94bf"],
]);

function overlay(source: string, patch: string) {
  const [diff, before, after, hunk, ...lines] = patch.split("\n");
  if (diff !== "diff --git a/" + sourceFile + " b/" + sourceFile ||
      before !== "--- a/" + sourceFile || after !== "+++ b/" + sourceFile || lines.pop() !== "") return;
  const sizes = /^@@ -1,(\d+) \+1,(\d+) @@$/.exec(hunk);
  if (!sizes || lines.some((line) => !/^[ +-]/.test(line))) return;
  const input = lines.filter((line) => !line.startsWith("+")).map((line) => line.slice(1));
  const output = lines.filter((line) => !line.startsWith("-")).map((line) => line.slice(1));
  if (input.length !== Number(sizes[1]) || output.length !== Number(sizes[2]) || input.join("\n") + "\n" !== source) return;
  return output.join("\n") + "\n";
}

const workerCode = [
  'const { parentPort } = require("node:worker_threads");',
  'const { registerHooks } = require("node:module");',
  'const { run } = require("node:test");',
  'let job;',
  'registerHooks({ load(url, context, next) {',
  '  if (url === job?.sourceUrl) return { format: "module-typescript", source: job.source, shortCircuit: true };',
  '  if (url === job?.testUrl) return { format: "module", source: job.test, shortCircuit: true };',
  '  return next(url, context);',
  '} });',
  'parentPort.once("message", (message) => {',
  '  job = message;',
  ...collectTrustedTestEvents,
  '});',
].join("\n");

function startWorker(onIdleExpiry: () => void, onExit: () => void) {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: "", NO_COLOR: "1" };
  delete env.NODE_TEST_CONTEXT;
  const worker = new Worker(workerCode, { eval: true, stdout: true, stderr: true, env, execArgv: [] });
  let exited = false;
  let dispatched = false;
  let messages = 0;
  let report: unknown;
  worker.on("message", (message: unknown) => {
    if (++messages === 1 && dispatched) report = message;
  });
  let termination: Promise<number> | undefined;
  const dispose = () => exited ? Promise.resolve() : (termination ??= worker.terminate()).then(() => {});
  const idle = setTimeout(() => {
    onIdleExpiry();
    void dispose();
  }, 2500).unref();
  const finished = new Promise<number>((resolve, reject) => {
    worker.once("error", reject);
    worker.once("exit", (code) => {
      clearTimeout(idle);
      exited = true;
      onExit();
      resolve(code);
    });
  });
  void finished.catch(() => {});
  worker.unref();
  return {
    dispose,
    lease() {
      clearTimeout(idle);
      worker.ref();
    },
    async run(cwd: string, test: string, source: string, signal?: AbortSignal) {
      const timeout = AbortSignal.timeout(30_000);
      const cancellation = signal ? AbortSignal.any([timeout, signal]) : timeout;
      const abort = () => { void dispose(); };
      const testPath = join(cwd, testFile);
      cancellation.addEventListener("abort", abort, { once: true });
      try {
        cancellation.throwIfAborted();
        worker.stdout.resume();
        worker.stderr.resume();
        dispatched = true;
        worker.postMessage({ testPath, test, source, testUrl: pathToFileURL(testPath).href, sourceUrl: pathToFileURL(join(cwd, sourceFile)).href });
        const code = await finished;
        cancellation.throwIfAborted();
        const result = code === 0 && messages === 1 ? readTrustedTestResult(report, cwd) : undefined;
        if (!result) throw new Error("Virtual test worker exited unexpectedly");
        return result;
      } finally {
        cancellation.removeEventListener("abort", abort);
        await dispose();
      }
    },
  };
}

const workers = new TrustedWorkerPool(3, startWorker);

export async function openTrustedShadow(template: string, main: string, commit: string, patches: ReadonlyMap<string, string>, incremental: boolean) {
  const blobs = await Promise.all([...reviewedFiles].map(async ([path, expected]) => {
    const contents = await readFile(join(template, path), "utf8");
    const bytes = Buffer.from(contents.replaceAll("\r\n", "\n"));
    return { path, bytes, verified: createHash("sha256").update(bytes).digest("hex") === expected };
  })).catch(() => undefined);
  if (!blobs || blobs.some(({ verified }) => !verified)) return;
  const tree = await command("git", ["ls-tree", "-r", "-z", commit], main);
  if (tree.code) return;
  const records = tree.stdout.split("\0").filter(Boolean);
  if (records.length !== blobs.length) return;
  const algorithm = commit.length === 64 ? "sha256" : "sha1";
  for (const { path, bytes } of blobs) {
    const hash = createHash(algorithm).update("blob " + bytes.length + "\0").update(bytes).digest("hex");
    if (!records.includes("100644 blob " + hash + "\t" + path)) return;
  }

  const files = new Map(blobs.map(({ path, bytes }) => [path, bytes.toString("utf8")]));
  const baseline = files.get(sourceFile)!;
  const test = files.get(testFile)!;
  const compile = virtualCompiler(template, files, sourceFile, incremental);
  if (!compile) return;
  const sources = new Map<string, string>();
  for (const [id, patch] of patches) {
    const source = overlay(baseline, patch);
    if (source === undefined) return;
    sources.set(id, source);
  }
  const reserve = { replenished: 0, leased: 0, idleExpired: 0 };
  let usedWorker = false;
  const fillReserve = () => workers.fill(sources.size, () => reserve.replenished++, () => reserve.idleExpired++);
  if (incremental) fillReserve();
  const sourceFor = (id: string, patch?: string) => {
    const source = patch === undefined ? sources.get(id) : overlay(baseline, patch);
    if (source === undefined) throw new Error("Built-in patch cannot be applied to the virtual snapshot");
    return source;
  };
  return {
    baseline: () => compile("baseline", baseline),
    diagnose: (id: string, patch?: string) => compile(id, sourceFor(id, patch)),
    reserveStats: () => ({ ...reserve, ...workers.stats() }),
    replenish: () => {
      if (incremental && usedWorker) {
        usedWorker = false;
        fillReserve();
      }
    },
    prepareTest: (id: string, patch?: string, signal?: AbortSignal) => {
      const source = sourceFor(id, patch);
      usedWorker = true;
      const release = new AbortController();
      const cancellation = signal ? AbortSignal.any([signal, release.signal]) : release.signal;
      const pending = workers.lease(cancellation).then(({ worker, fromReserve }) => {
        if (fromReserve) reserve.leased++;
        const abort = () => { void worker.dispose(); };
        cancellation.addEventListener("abort", abort, { once: true });
        if (cancellation.aborted) abort();
        return {
          worker,
          close: () => {
            cancellation.removeEventListener("abort", abort);
            return worker.dispose();
          },
        };
      });
      void pending.catch(() => {});
      return Object.assign(async () => {
        const { worker, close } = await pending;
        try {
          return await worker.run(template, test, source, cancellation);
        } finally {
          await close();
        }
      }, {
        close: async () => {
          release.abort();
          await (await pending.catch(() => undefined))?.close();
        },
      });
    },
  };
}
