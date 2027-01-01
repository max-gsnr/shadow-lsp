import { Workspace } from "./engine/workspace.ts";
import { command } from "./engine/checks.ts";

const signed = (number: number) => (number >= 0 ? "+" : "") + number;
const formatDelta = (number: number, label: string) => signed(number) + " " + label + (Math.abs(number) === 1 ? "" : "s");
const abort = new AbortController();
const onInterrupt = () => abort.abort("SIGINT");
const onTerminate = () => abort.abort("SIGTERM");
process.on("SIGINT", onInterrupt);
process.on("SIGTERM", onTerminate);
let parentWatch: ReturnType<typeof setInterval> | undefined;

async function watchNpmParent() {
  if (process.platform === "win32" || process.env.npm_lifecycle_event !== "cli") return;
  const parent = process.ppid;
  const result = await command("ps", ["-o", "ppid=", "-p", String(parent)], process.cwd(), 2_000).catch(() => undefined);
  const grandparent = Number(result?.stdout.trim());
  const ancestors = [parent, grandparent].filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  const check = () => {
    for (const pid of ancestors) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") onTerminate();
      }
    }
  };
  parentWatch = setInterval(check, 100);
  parentWatch.unref();
  check();
}

async function main() {
  const input = process.argv.slice(2);
  const args = input.filter((arg) => arg !== "--force");
  const force = input.length !== args.length;
  const promote = args.indexOf("--promote");
  const id = promote === -1 ? undefined : args[promote + 1];
  const reset = args.length === 1 && args[0] === "--reset";
  if ((force && (!id || input.length - args.length !== 1)) ||
      (!reset && !(args.length === 1 && args[0] === "run") &&
      !(id && (args.length === 2 && promote === 0 || args.length === 3 && args[0] === "run" && promote === 1)))) {
    throw new Error("Usage: npm run cli -- run [--promote <a|b|c> [--force]] | --promote <a|b|c> [--force] | --reset");
  }
  await watchNpmParent();
  abort.signal.throwIfAborted();
  const workspace = await Workspace.open();
  abort.signal.throwIfAborted();
  if (reset) {
    const status = await workspace.resetMainWorkspace();
    console.log("Baseline restored:", status.commit.slice(0, 8));
    return;
  }
  const candidates = id && args[0] !== "run" ? workspace.select([id]) : workspace.candidates;
  const winner = id ? workspace.select([id])[0] : undefined;
  const validation = await workspace.runCandidates(candidates, undefined, abort.signal);
  console.log("\nShadowLSP / dispatch-queue\n");
  console.table(validation.results.map((result) => ({
    Candidate: candidates.find((candidate) => candidate.id === result.candidateId)?.name,
    Status: result.step,
    Diagnostics: result.delta ? formatDelta(result.delta.errorDelta, "error") + " / " + formatDelta(result.delta.warningDelta, "warning") : result.message,
    Tests: result.tests ? result.tests.cases.filter((item) => item.passed).length + "/" + result.tests.cases.length : "—",
    Duration: result.timings?.totalMs + " ms",
  })));
  console.log(validation.mainUntouched ? "Main workspace stayed clean and untouched." : "Main workspace changed during validation.");
  for (const item of validation.results) if (item.cleanupWarning) console.warn(item.candidateId + ": " + item.cleanupWarning);
  if (winner) {
    const result = await workspace.promoteCandidate(winner, validation, { force, signal: abort.signal });
    console.log(result.workspace.promotedWithIssues ? "Promoted with issues:" : "Promoted:", winner.name, "→", result.workspace.commit.slice(0, 8), "|", result.tests.cases.filter((item) => item.passed).length, "passed,", result.tests.failed, "failed on main");
  } else if (validation.results.some((result) => result.step === "error") || !validation.mainUntouched) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  if (!abort.signal.aborted) {
    console.error("ShadowLSP:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}).finally(() => {
  clearInterval(parentWatch);
  process.off("SIGINT", onInterrupt);
  process.off("SIGTERM", onTerminate);
  if (abort.signal.aborted) {
    console.error("ShadowLSP: interrupted; shadow workspace cleanup finished.");
    process.exitCode = abort.signal.reason === "SIGINT" ? 130 : 143;
  }
});
