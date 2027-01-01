import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

export const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const dependencies = join(projectRoot, "node_modules");
const image = "node:24-bookworm-slim";

export async function command(executable: string, args: string[], cwd: string, timeout = 30_000) {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: "", NO_COLOR: "1" };
  delete env.NODE_TEST_CONTEXT;
  return new Promise<{ stdout: string; stderr: string; code: number }>((resolve, reject) => {
    execFile(executable, args, { cwd, timeout, maxBuffer: 1024 * 1024, env }, (error, stdout, stderr) => {
      if (!error) return resolve({ stdout, stderr, code: 0 });
      if (typeof error.code !== "number") return reject(error);
      resolve({ stdout, stderr, code: error.code });
    });
  });
}

export async function git(args: string[], cwd: string) {
  const result = await command("git", args, cwd);
  if (result.code) throw new Error(result.stderr.trim() || "Git command failed");
  return result.stdout.trim();
}

async function check(cwd: string, sandbox: boolean, args: string[]) {
  if (!sandbox) return command(process.execPath, args, cwd);
  const name = "shadowlsp-" + randomUUID();
  try {
    return await command("docker", [
      "run", "--rm", "--name", name, "--pull=never", "--network=none",
      "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=65534:65534",
      "--pids-limit=64", "--memory=256m", "--cpus=1",
      "--mount", "type=bind,source=" + cwd + ",target=/workspace,readonly",
      "--mount", "type=bind,source=" + dependencies + ",target=/tools,readonly",
      "--workdir=/workspace", image, "node", ...args,
    ], projectRoot, 20_000);
  } finally {
    await command("docker", ["rm", "-f", name], projectRoot, 5_000).catch(() => undefined);
  }
}

export interface Diagnostic {
  file: string;
  line: number | null;
  column: number | null;
  code: string;
  severity: "error" | "warning";
  message: string;
}

export function parseDiagnostics(output: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const line of output.trimEnd().split("\n")) {
    const at = /^(.*?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/.exec(line);
    const global = /^(error|warning) (TS\d+): (.*)$/.exec(line);
    const last = diagnostics.at(-1);
    if (at) diagnostics.push({ file: at[1], line: Number(at[2]), column: Number(at[3]), severity: at[4] === "error" ? "error" : "warning", code: at[5], message: at[6] });
    else if (global) diagnostics.push({ file: "", line: null, column: null, severity: global[1] === "error" ? "error" : "warning", code: global[2], message: global[3] });
    else if (last && /^\s+\S/.test(line)) last.message += "\n" + line.trim();
  }
  return diagnostics;
}

export async function diagnose(cwd: string, sandbox = false) {
  const tsc = sandbox ? posix.join("/tools", "typescript", "bin", "tsc") : join(dependencies, "typescript", "bin", "tsc");
  const result = await check(cwd, sandbox, [tsc, "--noEmit", "--pretty", "false", "--project", "tsconfig.json"]);
  const diagnostics = parseDiagnostics(result.stdout);
  if (result.code && !diagnostics.length) throw new Error(sandbox ? "Sandbox compiler failed. Check Docker and the node:24-bookworm-slim image." : result.stderr.trim() || "TypeScript compiler failed");
  return diagnostics;
}

export function diagnosticDelta(baseline: Diagnostic[], current: Diagnostic[]) {
  const key = (d: Diagnostic) => JSON.stringify([d.file, d.code, d.severity, d.message]);
  const difference = (a: Diagnostic[], b: Diagnostic[]) => {
    const unmatched = b.map(key);
    return a.filter((d) => {
      const index = unmatched.indexOf(key(d));
      if (index === -1) return true;
      unmatched.splice(index, 1);
      return false;
    });
  };
  const count = (items: Diagnostic[], severity: Diagnostic["severity"]) => items.filter((d) => d.severity === severity).length;
  return {
    errorDelta: count(current, "error") - count(baseline, "error"),
    warningDelta: count(current, "warning") - count(baseline, "warning"),
    fixedDiagnostics: difference(baseline, current),
    newDiagnostics: difference(current, baseline),
  };
}

export async function runTargetedTests(cwd: string, sandbox = false) {
  const result = await check(cwd, sandbox, ["--test", "--test-reporter=tap", "test/task-queue.test.mjs"]);
  const cases = [...result.stdout.matchAll(/^(ok|not ok) \d+ - (.+)$/gm)].map(([, status, name]) => ({ name, passed: status === "ok" }));
  if (!cases.length || result.code > 1 || (!result.code && cases.some((test) => !test.passed))) {
    throw new Error(sandbox ? "Sandbox test runner failed. Check Docker and the node:24-bookworm-slim image." : result.stderr.trim() || "Test runner returned no reliable results");
  }
  return { passed: cases.filter((test) => test.passed).length, failed: cases.filter((test) => !test.passed).length, cases };
}
