import { access, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { builtInCandidates, sourceFile } from "./candidates.ts";
import type { Candidate } from "./candidates.ts";
import { command, diagnose, diagnosticDelta, git, projectRoot, publicError, runTargetedTests } from "./checks.ts";
import type { Diagnostic } from "./checks.ts";
import { fixturePaths, normalizeFixtureLineEndings, readVerifiedFixture, testFile } from "./fixture.ts";
import { removeShadow, sweepShadows, withRepoLock } from "./repo-lock.ts";
import type { openTrustedShadow } from "./trusted-shadow.ts";

export type Step = "queued" | "creating_worktree" | "applying_patch" | "running_lsp" | "running_tests" | "done" | "error";
type Timings = { worktreeMs: number; patchMs: number; lspMs: number; testMs: number; cleanupMs: number; totalMs: number };
type TestResults = Awaited<ReturnType<typeof runTargetedTests>>;
type Delta = ReturnType<typeof diagnosticDelta>;

export interface CandidateEvent {
  candidateId: string;
  step: Step;
  baseCommit?: string;
  strategy?: "virtual" | "cached";
  timings?: Partial<Timings>;
  diagnostics?: Diagnostic[];
  delta?: Delta;
  tests?: TestResults;
  message?: string;
  cleanupWarning?: string;
}

export interface Validation {
  results: CandidateEvent[];
  baseCommit: string;
  mainUntouched: boolean;
}

export const customId = "custom";
export const maxPatchBytes = 32_768;
const baselineTag = "shadowlsp-baseline";
const baselineSubject = "Baseline sample workspace";
const unsigned = ["-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false"];
const noHooks = ["-c", "core.hooksPath=/dev/null"];
const statusOptions = ["--untracked-files=normal", "--no-show-stash", "--ignore-submodules=none"];
const logOptions = ["--no-show-signature", "--no-notes", "--no-decorate", "--encoding=UTF-8", "--no-color"];
const runtimePath = () => process.env.SHADOWLSP_RUNTIME ?? join(projectRoot, ".shadow-lsp-runtime");
export type ValidationMode = "legacy" | "compiler" | "virtual" | "cache" | "default";
type Shadow = NonNullable<Awaited<ReturnType<typeof openTrustedShadow>>>;

export class Workspace {
  readonly root: string;
  readonly main: string;
  readonly candidates: Candidate[];
  private baseline: Diagnostic[];
  private baselineCommit: string;
  private activeRuns = 0;
  private mutating = false;
  private pendingCleanup = new Set<string>();
  private current: { commit: string; diagnostics: Diagnostic[] };
  private readonly builtInPatches: ReadonlyMap<string, string>;
  private readonly mode: ValidationMode;
  private readonly baselineSource: string;
  private shadow?: Shadow;
  private readonly trustedResults = new Map<string, { diagnostics: Diagnostic[]; tests: TestResults }>();

  private constructor(root: string, baselineSource: string, baseline: Diagnostic[], baselineCommit: string, mode: ValidationMode) {
    this.root = root;
    this.mode = mode;
    this.main = join(root, "sample-repo");
    this.baselineSource = baselineSource;
    this.candidates = builtInCandidates(baselineSource);
    this.builtInPatches = new Map(this.candidates.map(({ id, patch }) => [id, patch]));
    this.baseline = baseline;
    this.baselineCommit = baselineCommit;
    this.current = { commit: baselineCommit, diagnostics: baseline };
  }

  static async open(runtime = runtimePath(), mode: ValidationMode = process.env.SHADOWLSP_LEGACY_RUNNER === "1" ? "legacy" : "default") {
    const root = resolve(runtime);
    const template = join(projectRoot, "sample-template");
    const main = join(root, "sample-repo");
    await mkdir(root, { recursive: true });
    return withRepoLock(root, () => Workspace.initialize(root, main, template, mode));
  }

  static async resetRuntime(signal?: AbortSignal) {
    const root = resolve(runtimePath());
    const main = join(root, "sample-repo");
    await mkdir(root, { recursive: true });
    return withRepoLock(root, async () => {
      const commit = await Workspace.initializeRepository(main, join(projectRoot, "sample-template"));
      signal?.throwIfAborted();
      await Workspace.restoreBaseline(main, commit);
      await sweepShadows(root, main);
      return commit;
    });
  }

  private static async initializeRepository(main: string, template: string) {
    await mkdir(main, { recursive: true });
    try {
      await access(join(main, ".git"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await git(["init", "--template=", "-b", "main"], main);
    }
    if (!await Workspace.hasRef(main, "HEAD")) {
      await cp(template, main, { recursive: true });
      await normalizeFixtureLineEndings(main);
      await git(["-c", "core.autocrlf=false", "-c", "core.safecrlf=false", "add", "--force", "--", ...fixturePaths], main);
      await Workspace.commit(main, baselineSubject);
    }
    const tagRef = "refs/tags/" + baselineTag;
    if (!await Workspace.hasRef(main, tagRef)) {
      const rootCommit = await git(["rev-list", "--max-parents=0", "HEAD"], main);
      if (rootCommit.includes("\n") || await git(["show", "-s", ...logOptions, "--format=%s", rootCommit], main) !== baselineSubject) {
        throw new Error("The generated repository is missing its original baseline commit");
      }
      if (!await readVerifiedFixture(template, main, rootCommit)) {
        throw new Error("The generated baseline commit does not match the shipped fixture manifest");
      }
      await git([...unsigned, "tag", baselineTag, rootCommit], main);
    }
    return git(["rev-parse", "--verify", tagRef + "^{commit}"], main);
  }

  private static async hasRef(main: string, ref: string) {
    const result = await command("git", ["rev-parse", "--verify", "--quiet", ref], main);
    if (result.code === 0 || result.code === 1) return result.code === 0;
    throw new Error(result.stderr.trim() || "Could not check generated repository refs");
  }

  private static async initialize(root: string, main: string, template: string, mode: ValidationMode) {
    const commit = await Workspace.initializeRepository(main, template);
    await sweepShadows(root, main);
    const baselineSource = await readFile(join(template, sourceFile), "utf8");
    const workspace = new Workspace(root, baselineSource, [], commit, mode);
    const head = await git(["rev-parse", "HEAD"], main);
    if (mode !== "legacy" && mode !== "compiler") {
      workspace.shadow = await (await import("./trusted-shadow.ts")).openTrustedShadow(template, main, commit, workspace.builtInPatches, mode === "default");
    }
    if (workspace.shadow) {
      workspace.baseline = workspace.shadow.baseline();
    } else if (head === commit && !await workspace.worktreeStatus()) {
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
    return git([...unsigned, "-c", "user.name=ShadowLSP", "-c", "user.email=demo@shadowlsp.local", ...noHooks,
      "-c", "i18n.commitEncoding=UTF-8", "commit", "--cleanup=verbatim", "-m", subject, "-m", body], cwd);
  }

  private static worktreeStatus(main: string) {
    return git(["--no-optional-locks", "-c", "color.status=never", "status", "--short", "--no-branch", ...statusOptions], main);
  }

  private worktreeStatus() {
    return Workspace.worktreeStatus(this.main);
  }

  private static async restoreBaseline(main: string, commit: string) {
    if (await Workspace.worktreeStatus(main)) throw new Error("Move or restore uncommitted files in the generated sample before resetting");
    await git(["reset", "--hard", commit], main);
  }

  getMainWorkspaceStatus() {
    return withRepoLock(this.root, () => this.readMainWorkspaceStatus());
  }

  getWorkspaceFiles() {
    return withRepoLock(this.root, async () => {
      const commit = await git(["rev-parse", "HEAD"], this.main);
      const files = await Promise.all([sourceFile, testFile].map(async (path) => {
        const result = await command("git", ["show", commit + ":" + path], this.main);
        if (result.code) throw new Error("Unable to read " + path + " from main");
        return { path, content: result.stdout };
      }));
      return { commit, files };
    });
  }

  private async readMainWorkspaceStatus() {
    const [status, commit, subject, body] = await Promise.all([
      this.worktreeStatus(), git(["rev-parse", "HEAD"], this.main),
      git(["log", "-1", ...logOptions, "--format=%s", "HEAD", "--"], this.main),
      git(["log", "-1", ...logOptions, "--format=%b", "HEAD", "--"], this.main),
    ]);
    const untouched = status === "" && commit === this.baselineCommit;
    const promoted = subject.startsWith("Promote ") ? subject.slice("Promote ".length) : null;
    let diagnostics = status ? null : this.current.diagnostics;
    const sandbox = body.split("\n")[0] === customId;
    if (!status && this.current.commit !== commit) {
      try {
        diagnostics = await diagnose(this.main, sandbox);
        this.current = { commit, diagnostics };
      } catch (error) {
        if (!sandbox) throw error;
        diagnostics = null;
      }
    }
    return {
      status, commit, baselineCommit: this.baselineCommit, clean: status === "", untouched, promoted,
      promotedWithIssues: Boolean(promoted && (body.includes("Promoted-with-issues: yes") || diagnostics?.some((item) => item.severity === "error"))),
      diagnostics, baselineDiagnostics: this.baseline, candidates: this.candidates,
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
      if (typeof customPatch !== "string" || !customPatch.trim() || Buffer.byteLength(customPatch) > maxPatchBytes) {
        throw new Error("Custom patch must be a non-empty unified diff up to 32 KiB");
      }
      selected.push({ id: customId, name: "Custom Patch", description: "Reviewer-supplied patch, checked in a restricted container.", patch: customPatch });
    }
    if (!selected.length) throw new Error("Select at least one candidate");
    return selected;
  }

  private async validationBase(fast: boolean) {
    if (fast) {
      const output = await git(["--no-optional-locks", "status", "--porcelain=v2", "--branch", ...statusOptions], this.main);
      const lines = output.split("\n");
      const commit = /^# branch\.oid ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(lines[0])?.[1];
      if (commit === this.baselineCommit) {
        return { commit, clean: lines.every((line) => line.startsWith("# ")), diagnostics: this.baseline };
      }
    }
    return this.readMainWorkspaceStatus();
  }

  async runCandidates(candidates: Candidate[], emit: (event: CandidateEvent) => void = () => {}, signal?: AbortSignal): Promise<Validation> {
    return this.validate(candidates, emit, signal, false);
  }

  runBuiltInVariant(variant: number, emit: (event: CandidateEvent) => void = () => {}) {
    if (!Number.isSafeInteger(variant) || variant < 1) throw new Error("Invalid built-in variant");
    return this.validate(builtInCandidates(this.baselineSource, variant), emit, undefined, true)
      .then(({ results, mainUntouched }) => ({ results, mainUntouched }));
  }

  getWorkerReserveStats() {
    return this.shadow?.reserveStats();
  }

  private async validate(candidates: Candidate[], emit: (event: CandidateEvent) => void, signal: AbortSignal | undefined, fresh: boolean): Promise<Validation> {
    signal?.throwIfAborted();
    if (this.mutating) throw new Error("Workspace is being updated");
    this.activeRuns++;
    try {
      const selected = candidates.map((candidate) => ({ ...candidate }));
      const virtual = Boolean(this.shadow && (fresh || selected.every((candidate) => this.isBuiltIn(candidate))));
      const fast = virtual && this.mode === "default";
      const status = await withRepoLock(this.root, async () => {
        await this.sweep(!fast);
        return this.validationBase(fast);
      });
      signal?.throwIfAborted();
      if (!status.clean) throw new Error("Restore the uncommitted changes before validating candidates");
      if (status.commit !== this.baselineCommit && selected.some((candidate) => candidate.id !== customId)) {
        throw new Error("Reset to the clean baseline before validating built-in candidates, or use a custom patch against current main");
      }
      const reference = status.diagnostics;
      if (!reference) throw new Error("Current main diagnostics are unavailable. Check Docker or reset the workspace.");
      for (const candidate of selected) emit({ candidateId: candidate.id, step: "queued", baseCommit: status.commit });
      const results = await Promise.all(selected.map((candidate) =>
        virtual && this.shadow
          ? this.runVirtual(this.shadow, candidate, status.commit, reference, emit, signal, fresh)
          : this.runCandidate(candidate, status.commit, reference, emit, signal)));
      signal?.throwIfAborted();
      const after = await withRepoLock(this.root, () => this.validationBase(fast));
      return { results, baseCommit: status.commit, mainUntouched: after.clean && after.commit === status.commit };
    } finally {
      this.activeRuns--;
      if (!signal?.aborted && !this.activeRuns && this.shadow) {
        setImmediate(() => {
          if (!signal?.aborted && !this.activeRuns && !this.mutating) this.shadow?.replenish();
        }).unref();
      }
    }
  }

  private async apply(candidate: Candidate, cwd: string, patchPath: string) {
    const patch = candidate.patch.endsWith("\n") ? candidate.patch : candidate.patch + "\n";
    await writeFile(patchPath, patch, { mode: 0o600 });
    const apply = async (args: string[]) => {
      const result = await command("git", ["-c", "apply.ignoreWhitespace=no", "apply", ...args, patchPath], cwd);
      if (result.code) throw new Error("Patch does not apply to " + sourceFile + ". Check the unified diff and baseline context.");
      return result.stdout.trim();
    };
    const summary = await apply(["--numstat", "-z"]);
    const allowed = new RegExp("^\\d+\\t\\d+\\t" + sourceFile.replace(".", "\\.") + "\\0$");
    if (!allowed.test(summary)) throw new Error("A patch may modify only " + sourceFile);
    await apply(["--index", "--whitespace=nowarn"]);
    const changed = await git(["diff", "--cached", "--raw", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--"], cwd);
    const [record, path, ...extra] = changed.split("\t");
    if (extra.length || path !== sourceFile || !/^:100644 100644 [a-f0-9]+ [a-f0-9]+ M$/.test(record)) {
      throw new Error("The patch must edit the existing source file without changing its mode");
    }
  }

  private isBuiltIn(candidate: Candidate) {
    return this.builtInPatches.get(candidate.id) === candidate.patch;
  }

  private async runVirtual(shadow: Shadow, candidate: Candidate, baseCommit: string, reference: Diagnostic[], emit: (event: CandidateEvent) => void, signal: AbortSignal | undefined, fresh: boolean): Promise<CandidateEvent> {
    const start = performance.now();
    const memoize = !fresh && (this.mode === "cache" || this.mode === "default");
    const cached = memoize ? this.trustedResults.get(candidate.id) : undefined;
    const patch = fresh ? candidate.patch : undefined;
    const strategy = cached ? "cached" : "virtual";
    const timings: Partial<Timings> = { worktreeMs: 0, patchMs: 0, cleanupMs: 0 };
    const event = (step: Step, data: Partial<CandidateEvent> = {}) => {
      const result = { candidateId: candidate.id, baseCommit, strategy, step, timings: { ...timings }, ...data } as const;
      emit(structuredClone(result));
      return result;
    };
    try {
      signal?.throwIfAborted();
      if (cached) {
        const { diagnostics, tests } = structuredClone(cached);
        timings.totalMs = Math.round(performance.now() - start);
        return event("done", { diagnostics, tests, delta: diagnosticDelta(reference, diagnostics) });
      }
      event("creating_worktree");
      const runTests = shadow.prepareTest(candidate.id, patch, signal);
      let dispatched = false;
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        signal?.throwIfAborted();
        event("applying_patch");
        event("running_lsp");
        signal?.throwIfAborted();
        const compilerStart = performance.now();
        const diagnostics = shadow.diagnose(candidate.id, patch);
        timings.lspMs = Math.round(performance.now() - compilerStart);
        const delta = diagnosticDelta(reference, diagnostics);
        signal?.throwIfAborted();
        event("running_tests", { diagnostics, delta });
        const testStart = performance.now();
        dispatched = true;
        const tests = await runTests();
        timings.testMs = Math.round(performance.now() - testStart);
        signal?.throwIfAborted();
        if (memoize) this.trustedResults.set(candidate.id, structuredClone({ diagnostics, tests }));
        timings.totalMs = Math.round(performance.now() - start);
        return event("done", { diagnostics, tests, delta });
      } finally {
        if (!dispatched) await runTests.close();
      }
    } catch (error) {
      if (!signal?.aborted) return this.runCandidate(candidate, baseCommit, reference, emit, signal);
      return event("error", { message: publicError(error) });
    }
  }

  private async runCandidate(candidate: Candidate, baseCommit: string, reference: Diagnostic[], emit: (event: CandidateEvent) => void, signal?: AbortSignal) {
    const start = performance.now();
    const timings: Partial<Timings> = {};
    let temp: string | undefined;
    let worktree: string | undefined;
    let result: CandidateEvent = { candidateId: candidate.id, step: "error" };
    const step = (next: Step, data: Partial<CandidateEvent> = {}) => {
      const event = { candidateId: candidate.id, step: next, baseCommit, timings: { ...timings }, ...data };
      emit(event);
      return event;
    };
    try {
      step("creating_worktree");
      temp = await mkdtemp(join(this.root, "run-" + process.pid + "-"));
      const candidatePath = join(temp, "checkout");
      await withRepoLock(this.root, async () => {
        signal?.throwIfAborted();
        await git([...noHooks, "worktree", "add", "--detach", candidatePath, baseCommit], this.main);
      });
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
      const diagnostics = this.mode === "compiler" && !sandbox && this.isBuiltIn(candidate)
        ? (await import("./trusted-compiler.ts")).diagnoseTrusted(worktree)
        : await diagnose(worktree, sandbox, signal);
      const delta = diagnosticDelta(reference, diagnostics);
      timings.lspMs = Math.round(performance.now() - phase);
      step("running_tests", { diagnostics, delta });
      phase = performance.now();
      const tests = await runTargetedTests(worktree, sandbox, signal);
      timings.testMs = Math.round(performance.now() - phase);
      result = { candidateId: candidate.id, step: "done", diagnostics, delta, tests };
    } catch (error) {
      result = { candidateId: candidate.id, step: "error", message: publicError(error, this.root) };
    } finally {
      const cleanupStart = performance.now();
      try {
        const directory = temp;
        if (directory) await withRepoLock(this.root, () => removeShadow(this.main, directory));
      } catch {
        if (temp) this.pendingCleanup.add(temp);
        result.cleanupWarning = "Shadow worktree cleanup is pending. Reset or restart to retry.";
      }
      timings.cleanupMs = performance.now() - cleanupStart;
    }
    timings.totalMs = Math.round(performance.now() - start);
    return step(result.step, { ...result, timings });
  }

  private async sweep(prune = true) {
    for (const directory of this.pendingCleanup) {
      try {
        await removeShadow(this.main, directory);
        this.pendingCleanup.delete(directory);
      } catch {
        continue;
      }
    }
    await sweepShadows(this.root, this.main, prune);
  }

  private async updateMain<T>(operation: () => Promise<T>) {
    if (this.activeRuns || this.mutating) throw new Error("Wait until workspace validation finishes");
    this.mutating = true;
    try {
      return await withRepoLock(this.root, operation);
    } finally {
      this.mutating = false;
    }
  }

  async promoteCandidate(candidate: Candidate, validation: Validation, { force = false, signal }: { force?: boolean; signal?: AbortSignal } = {}) {
    const validated = validation.results.find((item) => item.candidateId === candidate.id && item.step === "done");
    if (!validation.mainUntouched || !validated?.tests || !validated.diagnostics) {
      throw new Error("Only a completed candidate from an unchanged workspace can be promoted");
    }
    const hasIssues = (diagnostics: Diagnostic[], tests: TestResults) => tests.failed > 0 || diagnostics.some((item) => item.severity === "error");
    if (!force && hasIssues(validated.diagnostics, validated.tests)) throw new Error("This candidate has TypeScript errors or failing tests. Explicit override is required to promote it.");
    return this.updateMain(async () => {
      signal?.throwIfAborted();
      const status = await this.readMainWorkspaceStatus();
      if (!status.clean || status.commit !== validation.baseCommit) throw new Error("Main workspace changed; run validation again");
      if (!status.diagnostics) throw new Error("Current main diagnostics are unavailable. Check Docker or reset the workspace.");
      const temp = await mkdtemp(join(this.root, "promote-"));
      try {
        await this.apply(candidate, this.main, join(temp, "candidate.patch"));
        const sandbox = candidate.id === customId;
        const [diagnostics, tests] = await Promise.all([diagnose(this.main, sandbox, signal), runTargetedTests(this.main, sandbox, signal)]);
        signal?.throwIfAborted();
        const issues = hasIssues(diagnostics, tests);
        if (!force && issues) throw new Error("Checks failed on main; promotion was rolled back");
        await Workspace.commit(this.main, "Promote " + candidate.name, candidate.id + (issues ? "\n\nPromoted-with-issues: yes" : ""));
        this.current = { commit: await git(["rev-parse", "HEAD"], this.main), diagnostics };
        return { workspace: await this.readMainWorkspaceStatus(), tests, delta: diagnosticDelta(status.diagnostics, diagnostics) };
      } catch (error) {
        await git([...noHooks, "restore", "--source=HEAD", "--staged", "--worktree", "--", sourceFile], this.main);
        throw error;
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    });
  }

  async resetMainWorkspace() {
    return this.updateMain(async () => {
      await Workspace.restoreBaseline(this.main, this.baselineCommit);
      await this.sweep();
      this.current = { commit: this.baselineCommit, diagnostics: this.baseline };
      return this.readMainWorkspaceStatus();
    });
  }
}
