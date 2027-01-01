import { access, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { builtInCandidates, sourceFile } from "./candidates.ts";
import type { Candidate } from "./candidates.ts";
import { command, diagnose, diagnosticDelta, git, projectRoot, runTargetedTests } from "./checks.ts";
import type { Diagnostic } from "./checks.ts";

export type Step = "queued" | "creating_worktree" | "applying_patch" | "running_lsp" | "running_tests" | "done" | "error";
type Timings = { worktreeMs: number; patchMs: number; lspMs: number; testMs: number; totalMs: number };
type TestResults = Awaited<ReturnType<typeof runTargetedTests>>;
type Delta = ReturnType<typeof diagnosticDelta>;

export interface CandidateEvent {
  candidateId: string;
  step: Step;
  timings?: Partial<Timings>;
  diagnostics?: Diagnostic[];
  delta?: Delta;
  tests?: TestResults;
  message?: string;
}

export interface Validation {
  results: CandidateEvent[];
  baseCommit: string;
  mainUntouched: boolean;
}

export const customId = "custom";
const baselineTag = "shadowlsp-baseline";
const baselineSubject = "Baseline sample workspace";
const unsigned = ["-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false"];

export class Workspace {
  readonly root: string;
  readonly main: string;
  readonly candidates: Candidate[];
  private baseline: Diagnostic[];
  private baselineCommit: string;
  private activeRuns = 0;
  private mutating = false;
  private current: { commit: string; diagnostics: Diagnostic[] };

  private constructor(root: string, candidates: Candidate[], baseline: Diagnostic[], baselineCommit: string) {
    this.root = root;
    this.main = join(root, "sample-repo");
    this.candidates = candidates;
    this.baseline = baseline;
    this.baselineCommit = baselineCommit;
    this.current = { commit: baselineCommit, diagnostics: baseline };
  }

  static async open(runtime = process.env.SHADOWLSP_RUNTIME ?? join(projectRoot, ".shadow-lsp-runtime")) {
    const root = resolve(runtime);
    const template = join(projectRoot, "sample-template");
    const main = join(root, "sample-repo");
    await mkdir(main, { recursive: true });
    try {
      await access(join(main, ".git"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await git(["init", "-b", "main"], main);
    }
    if ((await command("git", ["rev-parse", "--verify", "--quiet", "HEAD"], main)).code === 1) {
      await cp(template, main, { recursive: true });
      await git(["add", "--all"], main);
      await Workspace.commit(main, baselineSubject);
    }
    const tagRef = "refs/tags/" + baselineTag;
    if ((await command("git", ["rev-parse", "--verify", "--quiet", tagRef], main)).code === 1) {
      const rootCommit = await git(["rev-list", "--max-parents=0", "HEAD"], main);
      if (rootCommit.includes("\n") || await git(["show", "-s", "--format=%s", rootCommit], main) !== baselineSubject) {
        throw new Error("The generated repository is missing its original baseline commit");
      }
      await git([...unsigned, "tag", baselineTag, rootCommit], main);
    }
    const commit = await git(["rev-parse", "--verify", tagRef + "^{commit}"], main);
    const baselineSource = await readFile(join(template, sourceFile), "utf8");
    const workspace = new Workspace(root, builtInCandidates(baselineSource), [], commit);
    const head = await git(["rev-parse", "HEAD"], main);
    if (head === commit && !await workspace.worktreeStatus()) {
      workspace.baseline = await diagnose(main);
    } else {
      const directory = await mkdtemp(join(root, "baseline-"));
      try {
        await cp(template, directory, { recursive: true });
        workspace.baseline = await diagnose(directory);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
    workspace.current = { commit, diagnostics: workspace.baseline };
    return workspace;
  }

  private static commit(cwd: string, subject: string, body = "") {
    return git([...unsigned, "-c", "user.name=ShadowLSP", "-c", "user.email=demo@shadowlsp.local", "-c", "core.hooksPath=/dev/null", "commit", "-m", subject, "-m", body], cwd);
  }

  private worktreeStatus() {
    return git(["status", "--short"], this.main);
  }

  async getMainWorkspaceStatus() {
    const [status, commit, subject, body] = await Promise.all([
      this.worktreeStatus(), git(["rev-parse", "HEAD"], this.main),
      git(["log", "-1", "--format=%s"], this.main), git(["log", "-1", "--format=%b"], this.main),
    ]);
    const untouched = status === "" && commit === this.baselineCommit;
    const promoted = subject.startsWith("Promote ") ? subject.slice("Promote ".length) : null;
    if (!status && this.current.commit !== commit) {
      this.current = { commit, diagnostics: await diagnose(this.main, body === customId) };
    }
    return {
      status, commit, baselineCommit: this.baselineCommit, clean: status === "", untouched, promoted,
      diagnostics: status ? null : this.current.diagnostics, baselineDiagnostics: this.baseline, candidates: this.candidates,
    };
  }

  select(ids: string[], customPatch?: string): Candidate[] {
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw new Error("Select unique built-in candidates");
    const selected = ids.map((id) => {
      const candidate = this.candidates.find((item) => item.id === id);
      if (!candidate) throw new Error("Unknown candidate: " + id);
      return candidate;
    });
    if (customPatch !== undefined) {
      if (typeof customPatch !== "string" || !customPatch.trim() || Buffer.byteLength(customPatch) > 32_768) {
        throw new Error("Custom patch must be a non-empty unified diff up to 32 KiB");
      }
      selected.push({ id: customId, name: "Custom Patch", description: "Reviewer-supplied patch, checked in a restricted container.", patch: customPatch });
    }
    if (!selected.length) throw new Error("Select at least one candidate");
    return selected;
  }

  async runCandidates(candidates: Candidate[], emit: (event: CandidateEvent) => void = () => {}): Promise<Validation> {
    if (this.mutating) throw new Error("Workspace is being updated");
    this.activeRuns++;
    try {
      const status = await this.getMainWorkspaceStatus();
      if (!status.untouched) throw new Error("Reset to the clean baseline before validating candidates");
      for (const candidate of candidates) emit({ candidateId: candidate.id, step: "queued" });
      const results = await Promise.all(candidates.map((candidate) => this.runCandidate(candidate, status.commit, emit)));
      const after = await this.getMainWorkspaceStatus();
      return { results, baseCommit: status.commit, mainUntouched: after.untouched && after.commit === status.commit };
    } finally {
      this.activeRuns--;
    }
  }

  private async apply(candidate: Candidate, cwd: string, patchPath: string) {
    const patch = candidate.patch.endsWith("\n") ? candidate.patch : candidate.patch + "\n";
    await writeFile(patchPath, patch, { mode: 0o600 });
    const summary = await git(["apply", "--numstat", "-z", patchPath], cwd);
    const allowed = new RegExp("^\\d+\\t\\d+\\t" + sourceFile.replace(".", "\\.") + "\\0$");
    if (!allowed.test(summary)) throw new Error("A patch may modify only " + sourceFile);
    await git(["apply", "--index", "--whitespace=nowarn", patchPath], cwd);
    const changed = await git(["diff", "--cached", "--raw", "--"], cwd);
    if (!changed.startsWith(":100644 100644 ") || !changed.endsWith("\t" + sourceFile) || !changed.includes(" M\t")) {
      throw new Error("The patch must edit the existing source file without changing its mode");
    }
  }

  private async runCandidate(candidate: Candidate, base: string, emit: (event: CandidateEvent) => void) {
    const start = performance.now();
    const timings: Partial<Timings> = {};
    let temp: string | undefined;
    let worktree: string | undefined;
    let result: CandidateEvent = { candidateId: candidate.id, step: "error" };
    const step = (next: Step, data: Partial<CandidateEvent> = {}) => {
      const event = { candidateId: candidate.id, step: next, timings: { ...timings }, ...data };
      emit(event);
      return event;
    };
    try {
      step("creating_worktree");
      temp = await mkdtemp(join(this.root, "run-"));
      const candidatePath = join(temp, "checkout");
      await git(["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", candidatePath, base], this.main);
      worktree = candidatePath;
      await symlink(join(projectRoot, "node_modules"), join(worktree, "node_modules"), "dir");
      timings.worktreeMs = Math.round(performance.now() - start);
      step("applying_patch");
      let phase = performance.now();
      await this.apply(candidate, worktree, join(temp, "candidate.patch"));
      timings.patchMs = Math.round(performance.now() - phase);
      step("running_lsp");
      phase = performance.now();
      const sandbox = candidate.id === customId;
      const diagnostics = await diagnose(worktree, sandbox);
      const delta = diagnosticDelta(this.baseline, diagnostics);
      timings.lspMs = Math.round(performance.now() - phase);
      step("running_tests", { diagnostics, delta });
      phase = performance.now();
      const tests = await runTargetedTests(worktree, sandbox);
      timings.testMs = Math.round(performance.now() - phase);
      result = { candidateId: candidate.id, step: "done", diagnostics, delta, tests };
    } catch (error) {
      result = { candidateId: candidate.id, step: "error", message: (error as Error).message };
    } finally {
      try {
        if (worktree) await git(["worktree", "remove", "--force", worktree], this.main);
        if (temp) await rm(temp, { recursive: true, force: true });
      } catch {
        result = { candidateId: candidate.id, step: "error", message: "Could not clean up the shadow worktree" };
      }
    }
    timings.totalMs = Math.round(performance.now() - start);
    return step(result.step, { ...result, timings });
  }

  private async updateMain<T>(operation: () => Promise<T>) {
    if (this.activeRuns || this.mutating) throw new Error("Wait until workspace validation finishes");
    this.mutating = true;
    try {
      return await operation();
    } finally {
      this.mutating = false;
    }
  }

  async promoteCandidate(candidate: Candidate, validation: Validation) {
    if (!validation.mainUntouched || !validation.results.some((item) => item.candidateId === candidate.id && item.step === "done" && item.tests && !item.tests.failed)) {
      throw new Error("Only a completed candidate that passed tests in an unchanged workspace can be promoted");
    }
    return this.updateMain(async () => {
      const status = await this.getMainWorkspaceStatus();
      if (!status.untouched || status.commit !== validation.baseCommit) throw new Error("Main workspace changed; reset and run again");
      const temp = await mkdtemp(join(this.root, "promote-"));
      try {
        await this.apply(candidate, this.main, join(temp, "candidate.patch"));
        const sandbox = candidate.id === customId;
        const [diagnostics, tests] = await Promise.all([diagnose(this.main, sandbox), runTargetedTests(this.main, sandbox)]);
        if (tests.failed) throw new Error("Tests failed on main; promotion was rolled back");
        await Workspace.commit(this.main, "Promote " + candidate.name, candidate.id);
        this.current = { commit: await git(["rev-parse", "HEAD"], this.main), diagnostics };
        return { workspace: await this.getMainWorkspaceStatus(), tests, delta: diagnosticDelta(this.baseline, diagnostics) };
      } catch (error) {
        await git(["restore", "--source=HEAD", "--staged", "--worktree", "--", sourceFile], this.main);
        throw error;
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    });
  }

  async resetMainWorkspace() {
    return this.updateMain(async () => {
      if (await this.worktreeStatus()) throw new Error("Move or restore uncommitted files in the generated sample before resetting");
      await git(["reset", "--hard", this.baselineCommit], this.main);
      await git(["worktree", "prune"], this.main);
      this.current = { commit: this.baselineCommit, diagnostics: this.baseline };
      return this.getMainWorkspaceStatus();
    });
  }
}
