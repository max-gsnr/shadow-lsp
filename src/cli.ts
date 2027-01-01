import { Workspace } from "./engine/workspace.ts";

const signed = (number: number) => (number >= 0 ? "+" : "") + number;
const formatDelta = (number: number, label: string) => signed(number) + " " + label + (Math.abs(number) === 1 ? "" : "s");

async function main() {
  const args = process.argv.slice(2);
  const promote = args.indexOf("--promote");
  const id = promote === -1 ? undefined : args[promote + 1];
  const reset = args.length === 1 && args[0] === "--reset";
  if (!reset && !(args.length === 1 && args[0] === "run") &&
      !(id && (args.length === 2 && promote === 0 || args.length === 3 && args[0] === "run" && promote === 1))) {
    throw new Error("Usage: npm run cli -- run [--promote <a|b|c>] | --promote <a|b|c> | --reset");
  }
  const workspace = await Workspace.open();
  if (reset) {
    const status = await workspace.resetMainWorkspace();
    console.log("Baseline restored:", status.commit.slice(0, 8));
    return;
  }
  const candidates = id && args[0] !== "run" ? workspace.select([id]) : workspace.candidates;
  const winner = id ? workspace.select([id])[0] : undefined;
  const validation = await workspace.runCandidates(candidates);
  console.log("\nShadowLSP / dispatch-queue\n");
  console.table(validation.results.map((result) => ({
    Candidate: candidates.find((candidate) => candidate.id === result.candidateId)?.name,
    Status: result.step,
    Diagnostics: result.delta ? formatDelta(result.delta.errorDelta, "error") + " / " + formatDelta(result.delta.warningDelta, "warning") : result.message,
    Tests: result.tests ? result.tests.cases.filter((item) => item.passed).length + "/" + result.tests.cases.length : "—",
    Duration: result.timings?.totalMs + " ms",
  })));
  console.log(validation.mainUntouched ? "Main workspace stayed clean and untouched." : "Main workspace changed during validation.");
  if (winner) {
    const result = await workspace.promoteCandidate(winner, validation);
    console.log("Promoted:", winner.name, "→", result.workspace.commit.slice(0, 8), "|", result.tests.passed, "passed,", result.tests.failed, "failed on main");
  } else if (validation.results.some((result) => result.step === "error") || !validation.mainUntouched) {
    process.exitCode = 1;
  }
}

main().catch((error: Error) => {
  console.error("ShadowLSP:", error.message);
  process.exitCode = 1;
});
