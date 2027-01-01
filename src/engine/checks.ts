import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { delimiter, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const dependencies = join(projectRoot, "node_modules");
const image = "node:24-bookworm-slim";
export const dockerRequired = "Custom patches require Docker. Start Docker and run: docker pull " + image + ". Built-in candidates do not need Docker.";

export async function dockerAvailable() {
  try {
    return (await command("docker", ["image", "inspect", image], projectRoot, 4_000)).code === 0;
  } catch {
    return false;
  }
}

export function publicError(value: unknown, cwd?: string) {
  let message = String(value instanceof Error ? value.message : value);
  for (const prefix of [cwd, process.env.SHADOWLSP_RUNTIME, projectRoot]) {
    if (prefix) message = message.replaceAll(prefix.replace(/[\\/]$/, "") + (prefix.includes("\\") ? "\\" : "/"), "");
  }
  return message.replace(/(?<![\w.\\/-])(?:file:\/\/)?(?:[a-z]:[\\/]|\/)(?:[^\s'"<>:;\\/]+[\\/])+([^\s'"<>:;\\/]+)/gi, "$1");
}

export async function command(executable: string, args: string[], cwd: string, timeout = 30_000, signal?: AbortSignal) {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: "", NO_COLOR: "1" };
  delete env.NODE_TEST_CONTEXT;
  if (executable === "git") {
    for (const key of [
      "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_GRAFT_FILE", "GIT_SHALLOW_FILE",
      "GIT_REPLACE_REF_BASE", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_TEMPLATE_DIR",
      "GIT_CONFIG", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS",
      "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_DATE",
      "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_DATE", "EMAIL",
    ]) delete env[key];
    env.GIT_CEILING_DIRECTORIES = delimiter + dirname(resolve(cwd));
    env.GIT_NO_REPLACE_OBJECTS = "1";
    env.GIT_ATTR_NOSYSTEM = "1";
    args = [
      "-c", "core.fsmonitor=false", "-c", "core.ignoreStat=false", "-c", "core.untrackedCache=false",
      "-c", "core.attributesFile=/dev/null", ...args,
    ];
  }
  return new Promise<{ stdout: string; stderr: string; code: number }>((resolve, reject) => {
    execFile(executable, args, { cwd, timeout, maxBuffer: 1024 * 1024, env, signal }, (error, stdout, stderr) => {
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

async function check(cwd: string, sandbox: boolean, args: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!sandbox) return command(process.execPath, args, cwd, 30_000, signal);
  const name = "shadowlsp-" + randomUUID();
  try {
    return await command("docker", [
      "run", "--rm", "--name", name, "--pull=never", "--network=none",
      "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=65534:65534",
      "--pids-limit=64", "--memory=256m", "--cpus=1",
      "--mount", "type=bind,source=" + cwd + ",target=/workspace,readonly",
      "--mount", "type=bind,source=" + dependencies + ",target=/tools,readonly",
      "--workdir=/workspace", image, "node", ...args,
    ], projectRoot, 20_000, signal);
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

export async function diagnose(cwd: string, sandbox = false, signal?: AbortSignal) {
  const tsc = sandbox ? posix.join("/tools", "typescript", "bin", "tsc") : join(dependencies, "typescript", "bin", "tsc");
  const result = await check(cwd, sandbox, [tsc, "--noEmit", "--pretty", "false", "--project", "tsconfig.json"], signal);
  const diagnostics = parseDiagnostics(result.stdout).map((item) => ({
    ...item,
    file: publicError(item.file),
    message: publicError(item.message, cwd),
  }));
  if (result.code && !diagnostics.length) throw new Error(sandbox ? "Sandbox compiler failed. " + dockerRequired : publicError(result.stderr.trim(), cwd) || "TypeScript compiler failed");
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

function testFailureDetail(block: string, outputBeforeCase: string, cwd: string) {
  const field = (key: string) => new RegExp("^  " + key + ": (?![|>])(.+)$", "m").exec(block)?.[1];
  const unquote = (value: string) => value.startsWith("'") && value.endsWith("'")
    ? value.slice(1, -1).replaceAll("''", "'") : value;
  const multiline = /^  error: [|>][-+]?\n((?:    [^\n]*\n)+)/m.exec(block)?.[1];
  const diff = multiline?.split("\n").map((line) => line.trim());
  const marker = diff?.indexOf("+ actual - expected") ?? -1;
  const diffValue = (prefix: string) => marker === -1 ? undefined
    : diff?.slice(marker + 1).find((line) => line.startsWith(prefix))?.slice(prefix.length);
  const expected = diffValue("- ") ?? field("expected");
  const actual = diffValue("+ ") ?? field("actual");
  const display = (value: string) => value === "~" ? "null" : value;
  if (expected !== undefined && actual !== undefined) {
    return publicError("Expected " + display(expected) + " / received " + display(actual), cwd).slice(0, 2048);
  }
  const message = unquote(field("error") ?? "") || multiline?.trim().split("\n")[0] || "";
  if (!message || message === "test failed") {
    const runtimeError = [...outputBeforeCase.matchAll(/^# (\w*Error: .+)$/gm)].at(-1)?.[1];
    if (runtimeError) return publicError(runtimeError, cwd).slice(0, 2048);
  }
  return publicError(message || "The test did not pass.", cwd).slice(0, 2048);
}

export async function runTargetedTests(cwd: string, sandbox = false, signal?: AbortSignal) {
  const result = await check(cwd, sandbox, ["--test", "--test-reporter=tap", "test/task-queue.test.mjs"], signal);
  return parseTargetedTests(result, cwd);
}

export function targetedTestRows(stdout: string) {
  return [...stdout.matchAll(/^(ok|not ok) (\d+) - (.+)$/gm)];
}

export function parseTargetedTests(result: { stdout: string; code: number }, cwd: string) {
  const rows = targetedTestRows(result.stdout);
  const cases = rows.map((row, index): { name: string; passed: boolean; detail?: string } => {
    const [, status, , name] = row;
    const passed = status === "ok";
    if (passed) return { name: publicError(name), passed };
    const block = result.stdout.slice(row.index + row[0].length, rows[index + 1]?.index);
    const before = result.stdout.slice(rows[index - 1]?.index ?? 0, row.index);
    return { name: publicError(name), passed, detail: testFailureDetail(block, before, cwd) };
  });
  const failures = cases.filter((test) => !test.passed).length;
  if (result.code || failures || !cases.length) {
    if (!failures) cases.push({ name: "Test runner did not complete successfully", passed: false });
    return { passed: 0, failed: Math.max(1, failures), cases };
  }
  return { passed: cases.length, failed: 0, cases };
}
