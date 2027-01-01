const $ = (id) => document.getElementById(id);
const cards = $("cards");
const steps = ["queued", "creating_worktree", "applying_patch", "running_lsp", "running_tests", "done"];
const labels = ["Queued", "Worktree", "Patch", "Diagnostics", "Tests", "Done"];
const timingKeys = ["worktreeMs", "patchMs", "lspMs", "testMs"];
const state = { workspace: null, selected: new Set(), results: new Map(), customPatch: "", customDraft: null, busy: false, runId: null, unchanged: false };
const patchTooLarge = (patch) => new TextEncoder().encode(patch).length > (state.workspace?.customPatch?.maxBytes ?? 32_768);
const patchSizeError = "Custom patches are limited to 32 KiB. Shorten the diff; your text has been kept.";

function el(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function pill(tone, label) {
  return el("span", "pill " + tone, label);
}

async function api(path, payload) {
  const options = payload === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  };
  const response = await fetch(path, { ...options, signal: AbortSignal.timeout(path === "/api/status" ? 12_000 : 45_000) });
  const data = await response.json().catch(() => ({}));
  if (response.status === 413) throw new Error(data.error || patchSizeError);
  if (!response.ok) throw new Error(data.error || "Request failed");
  return data;
}

function notice(message = "", error = false) {
  const node = $("notice");
  node.hidden = !message;
  node.textContent = message;
  node.classList.toggle("notice-error", error);
}

function diagnosticsList(items) {
  return items.map((item) => {
    const row = el("li");
    row.append(el("code", "", (item.file ? item.file + ":" + item.line + ":" + item.column + " · " : "") + item.code), el("span", "", item.message));
    return row;
  });
}

function renderWorkspace() {
  const workspace = state.workspace;
  if (!workspace) return;
  const status = $("repo-status");
  status.textContent = !workspace.clean ? "Uncommitted changes" : workspace.promoted
    ? (workspace.promotedWithIssues ? "Promoted with issues: " : "Promoted: ") + workspace.promoted
    : workspace.untouched ? "Untouched / clean" : "Baseline changed";
  status.className = "pill " + (!workspace.clean ? "bad" : workspace.promotedWithIssues ? "warn" : "good");
  $("commit").textContent = "main @ " + workspace.commit.slice(0, 8);
  const current = $("current-diagnostics");
  if (workspace.diagnostics) {
    const errors = workspace.diagnostics.filter((item) => item.severity === "error").length;
    const warnings = workspace.diagnostics.filter((item) => item.severity === "warning").length;
    current.textContent = errors + (errors === 1 ? " error" : " errors") + " · " + warnings + (warnings === 1 ? " warning" : " warnings");
    current.className = "pill " + (errors ? "bad" : warnings ? "warn" : "good");
  } else {
    current.textContent = "Diagnostics unavailable";
    current.className = "pill muted";
  }
  $("current-diagnostics-ref").textContent = "main @ " + workspace.commit.slice(0, 8);
  $("current-list").replaceChildren(...(workspace.diagnostics?.length ? diagnosticsList(workspace.diagnostics)
    : [el("li", "", workspace.diagnostics ? "No TypeScript diagnostics." : "No current diagnostics available.")]));
  const historical = workspace.commit !== workspace.baselineCommit || !workspace.clean;
  const panel = $("baseline-panel");
  if (panel.hidden || !historical) $("baseline-history").open = false;
  panel.hidden = !historical;
  $("baseline-ref").textContent = "Original commit " + workspace.baselineCommit.slice(0, 8) + " · not current main";
  const baseline = workspace.baselineDiagnostics;
  $("baseline-errors").textContent = baseline.filter((item) => item.severity === "error").length + " errors";
  $("baseline-warnings").textContent = baseline.filter((item) => item.severity === "warning").length + " warnings";
  $("baseline-list").replaceChildren(...diagnosticsList(baseline));
}

function acceptsCandidate(id) {
  return state.workspace?.clean && (id === "custom" || state.workspace.untouched);
}

function details(key, name, open, content) {
  const section = el("details", "card-detail");
  section.dataset.key = key;
  section.open = open.has(key);
  section.append(el("summary", "", name), content);
  return section;
}

function renderCards() {
  if (!state.workspace) return;
  const open = new Set([...cards.querySelectorAll("details[open]")].map((node) => node.dataset.key));
  const entries = [...state.workspace.candidates];
  if (state.customPatch) entries.push({ id: "custom", name: "Custom Patch", description: state.workspace.customPatch?.available === false ? "Docker is unavailable. Start Docker and install the sandbox image to run this patch." : "Your unified diff, executed in the Docker sandbox.", patch: state.customPatch });
  cards.replaceChildren(...entries.map((candidate) => {
    const result = state.results.get(candidate.id);
    const done = result?.step === "done";
    const failed = result?.step === "error";
    const active = result && !done && !failed;
    const passed = done && !result.diagnostics.some((item) => item.severity === "error") && result.tests.failed === 0;
    const testsFailed = done && result.tests.failed > 0;
    const hasIssues = done && !passed;
    const tone = passed ? "good" : testsFailed || failed ? "bad" : done ? "warn" : active ? "live" : "muted";
    const card = el("article", "card " + (passed ? "card-good" : ""));
    const meta = el("div", "card-meta");
    const choice = el("label", "choice");
    const input = el("input");
    input.type = "checkbox";
    input.checked = state.selected.has(candidate.id);
    input.disabled = state.busy || !acceptsCandidate(candidate.id);
    input.setAttribute("aria-label", "Include " + candidate.name);
    input.addEventListener("change", () => {
      if (input.checked) state.selected.add(candidate.id);
      else state.selected.delete(candidate.id);
      renderControls();
    });
    choice.append(input, el("span", "mono", candidate.id === "custom" ? "CUSTOM" : "CANDIDATE " + candidate.id.toUpperCase()));
    const phases = result?.strategy ? [labels[0], "Snapshot", ...labels.slice(2)] : labels;
    const status = pill(tone, testsFailed ? "Tests failed" : done ? "Complete" : failed ? "Error" : active ? phases[steps.indexOf(result.step)] : "Ready");
    if (active) status.prepend(el("i", "spinner"));
    meta.append(choice, status);
    const metrics = el("div", "metrics");
    const delta = result?.delta;
    const signed = (n) => (n >= 0 ? "+" : "") + n;
    const numbers = el("div", "numbers " + (delta ? (delta.errorDelta < 0 ? "green-text" : "amber-text") : ""));
    numbers.append(el("strong", "", delta ? signed(delta.errorDelta) : "—"), el("span", "", delta && Math.abs(delta.errorDelta) === 1 ? "error" : "errors"),
      el("b", "", "·"), el("strong", "", delta ? signed(delta.warningDelta) : "—"), el("span", "", "warnings"));
    const metricsBottom = el("div", "metrics-bottom");
    metricsBottom.append(pill(result?.tests ? (result.tests.failed ? "warn" : "good") : "muted", result?.tests ? result.tests.cases.filter((item) => item.passed).length + "/" + result.tests.cases.length + " cases passed" : "Tests pending"),
      el("code", "", result?.timings?.totalMs !== undefined ? (result.timings.totalMs / 1000).toFixed(2) + "s" : "—"));
    const deltaLabel = result?.baseCommit
      ? "DELTA VS " + (result.baseCommit === state.workspace.commit ? "MAIN " : "PREVIOUS MAIN ") + result.baseCommit.slice(0, 8)
      : "DIAGNOSTIC DELTA";
    metrics.append(el("div", "metric-label mono", deltaLabel), numbers, metricsBottom);
    if (result?.strategy === "cached") metrics.append(el("div", "metric-label mono", "REUSED TRUSTED CHECKS"));
    const timeline = el("ol", "timeline");
    const phase = steps.indexOf(result?.step);
    for (let i = 1; i <= 4; i++) {
      const phaseItem = el("li", phase > i ? "complete" : phase === i ? "current" : "");
      const timing = result?.timings?.[timingKeys[i - 1]];
      phaseItem.append(el("i"), el("span", "", phases[i]), el("code", "", timing !== undefined ? timing + "ms" : "—"));
      timeline.append(phaseItem);
    }
    card.append(meta, el("h3", "", candidate.name), el("p", "description", candidate.description), metrics, timeline);
    if (result?.message) card.append(el("p", "card-error", result.message));
    if (result?.cleanupWarning) card.append(el("p", "card-warning", result.cleanupWarning));
    const panels = el("div", "panels");
    if (result?.diagnostics) {
      const list = el("ul", "diagnostic-list");
      list.append(...(result.diagnostics.length ? diagnosticsList(result.diagnostics) : [el("li", "", "No remaining TypeScript diagnostics.")]));
      if (result.delta) list.append(el("li", "mono", result.delta.fixedDiagnostics.length + " fixed · " + result.delta.newDiagnostics.length + " introduced"));
      panels.append(details(candidate.id + "-diagnostics", "TypeScript diagnostics", open, list));
    }
    if (result?.tests) {
      const list = el("ul", "test-list");
      list.append(...result.tests.cases.map((item) => {
        const row = el("li", item.passed ? "green-text" : "amber-text", (item.passed ? "✓ " : "× ") + item.name);
        if (item.detail) row.append(el("pre", "test-detail", item.detail));
        return row;
      }));
      panels.append(details(candidate.id + "-tests", "Test cases", open, list));
    }
    const diff = el("pre", "diff");
    for (const line of candidate.patch.trimEnd().split("\n")) {
      diff.append(el("span", line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : "", line || " "));
    }
    panels.append(details(candidate.id + "-patch", "Unified diff", open, diff));
    card.append(panels);
    if (done) {
      const promote = el("button", passed ? "primary promote" : "secondary promote", "Promote to main workspace");
      promote.disabled = state.busy || !state.unchanged || !state.workspace.clean || result.baseCommit !== state.workspace.commit;
      if (hasIssues) promote.textContent = "Promote with issues…";
      promote.addEventListener("click", () => promoteCandidate(candidate, hasIssues));
      card.append(promote);
    }
    return card;
  }));
}

function renderControls() {
  $("run").disabled = state.busy || ![...state.selected].some(acceptsCandidate);
  $("reset").disabled = state.busy || !state.workspace?.clean;
  $("open-custom").disabled = state.busy || !state.workspace;
  $("open-custom").lastChild.textContent = state.customPatch ? " Edit custom patch" : " Custom patch";
  $("candidate-context").hidden = !state.workspace?.clean || state.workspace.untouched;
}

function render() {
  renderWorkspace();
  renderControls();
  renderCards();
}

async function validate() {
  if (state.selected.has("custom") && patchTooLarge(state.customPatch)) {
    notice(patchSizeError, true);
    return;
  }
  state.busy = true;
  state.unchanged = false;
  state.results.clear();
  render();
  notice("Creating isolated worktrees…");
  let started = false;
  try {
    const body = { candidateIds: [...state.selected].filter((id) => id !== "custom" && acceptsCandidate(id)) };
    if (state.selected.has("custom")) body.customPatch = state.customPatch;
    const { runId } = await api("/api/runs", body);
    started = true;
    state.runId = runId;
    await new Promise((resolve, reject) => {
      const stream = new EventSource("/api/runs/" + runId + "/stream");
      stream.onmessage = ({ data }) => {
        const message = JSON.parse(data);
        if (message.type === "candidate") {
          const { event } = message;
          state.results.set(event.candidateId, { ...state.results.get(event.candidateId), ...event, strategy: event.strategy });
          renderCards();
        } else {
          stream.close();
          if (message.type === "failed") reject(new Error(message.message));
          else {
            state.unchanged = message.mainUntouched;
            const errors = [...state.results.values()].filter((result) => result.step === "error").length;
            notice(state.unchanged
              ? (errors ? errors + " candidate(s) could not be validated. Main workspace stayed untouched." : "Validation complete. Main workspace stayed untouched.")
              : "The main workspace changed during this run. Reset and try again.", !state.unchanged || errors > 0);
            resolve();
          }
        }
      };
      stream.onerror = () => { stream.close(); reject(new Error("Lost the live validation stream. Reload to check workspace status.")); };
    });
  } catch (error) {
    notice(error.message, true);
  } finally {
    state.busy = false;
    render();
    if (started && !state.unchanged) {
      try {
        state.workspace = await api("/api/status");
        render();
      } catch (error) {
        notice(error.message, true);
      }
    }
  }
}

async function promoteCandidate(candidate, hasIssues) {
  if (hasIssues && !window.confirm(candidate.name + " has TypeScript errors or failing tests. Promote it to the main workspace anyway?")) return;
  state.busy = true;
  render();
  notice("Promoting and re-verifying " + candidate.name + "…");
  try {
    const result = await api("/api/runs/" + state.runId + "/promote/" + candidate.id, { force: hasIssues });
    state.workspace = { ...state.workspace, ...result.workspace };
    const passed = result.tests.cases.filter((item) => item.passed).length;
    notice((result.workspace.promotedWithIssues ? "Promoted with issues: " : "Promoted: ") + candidate.name + ". Main re-verified: " + passed + " test cases passed, " + result.tests.failed + " failed.", result.workspace.promotedWithIssues);
  } catch (error) {
    notice(error.message, true);
  } finally {
    state.busy = false;
    render();
  }
}

$("run").addEventListener("click", validate);
$("reset").addEventListener("click", async () => {
  state.busy = true;
  render();
  try {
    state.workspace = { ...state.workspace, ...await api("/api/reset", {}) };
    state.results.clear();
    state.runId = null;
    state.unchanged = false;
    notice("Baseline restored. Run validation to compare patches again.");
  } catch (error) {
    notice(error.message, true);
  } finally {
    state.busy = false;
    render();
  }
});

function showWorkspaceFiles(files) {
  const panel = $("workspace-file-panel");
  const tabs = files.map(({ path, content }, i) => {
    const tab = el("button", "", path);
    tab.type = "button";
    tab.id = "workspace-file-tab-" + i;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", panel.id);
    tab.addEventListener("click", () => {
      for (const button of tabs) {
        button.setAttribute("aria-selected", String(button === tab));
        button.tabIndex = button === tab ? 0 : -1;
      }
      panel.removeAttribute("aria-label");
      panel.setAttribute("aria-labelledby", tab.id);
      $("workspace-file-content").textContent = content || "(empty file)";
      panel.scrollTo(0, 0);
    });
    tab.addEventListener("keydown", (event) => {
      const next = { ArrowLeft: (i + tabs.length - 1) % tabs.length, ArrowRight: (i + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      tabs[next].click();
      tabs[next].focus();
    });
    return tab;
  });
  $("file-tabs").replaceChildren(...tabs);
  tabs[0]?.click();
}

$("open-custom").addEventListener("click", async () => {
  $("patch").value = state.customDraft ?? state.customPatch;
  $("remove-custom").hidden = !state.customPatch;
  const docker = state.workspace.customPatch;
  $("docker-status").textContent = docker?.message ?? "";
  $("docker-status").className = "pill " + (docker?.available ? "good" : "warn");
  $("starter-patch").disabled = !state.workspace.untouched;
  renderPatchError();
  $("custom-dialog").showModal();
  $("file-tabs").replaceChildren();
  $("workspace-file-panel").removeAttribute("aria-labelledby");
  $("workspace-file-panel").setAttribute("aria-label", "Workspace file contents");
  $("workspace-files-ref").textContent = "Read-only";
  $("workspace-file-content").textContent = "Loading workspace files…";
  const request = api("/api/workspace/files");
  $("custom-dialog").fileRequest = request;
  try {
    const { commit, files } = await request;
    if ($("custom-dialog").fileRequest !== request) return;
    $("workspace-files-ref").textContent = "Read-only · main @ " + commit.slice(0, 8);
    showWorkspaceFiles(files);
  } catch (error) {
    if ($("custom-dialog").fileRequest === request) $("workspace-file-content").textContent = "Unable to load workspace files: " + error.message;
  }
});
function renderPatchError() {
  const oversized = patchTooLarge($("patch").value);
  $("patch-error").hidden = !oversized;
  $("patch-error").textContent = oversized ? patchSizeError : "";
  $("patch").setAttribute("aria-invalid", String(oversized));
  return oversized;
}
$("patch").addEventListener("input", () => {
  state.customDraft = $("patch").value;
  renderPatchError();
});
$("starter-patch").addEventListener("click", () => {
  if ($("patch").value.trim() && !window.confirm("Replace the current draft with the starter diff?")) return;
  $("patch").value = state.workspace.candidates[0].patch;
  state.customDraft = $("patch").value;
  renderPatchError();
  $("patch").focus();
});
$("close-custom").addEventListener("click", () => $("custom-dialog").close());
$("remove-custom").addEventListener("click", () => {
  state.customPatch = "";
  state.customDraft = null;
  state.selected.delete("custom");
  state.results.delete("custom");
  $("custom-dialog").close();
  render();
});
$("custom-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!$("patch").value.trim() || renderPatchError()) return;
  state.customPatch = $("patch").value;
  state.customDraft = null;
  state.results.delete("custom");
  state.selected.add("custom");
  $("custom-dialog").close();
  render();
});

try {
  state.workspace = await api("/api/status");
  state.selected = new Set(state.workspace.candidates.map((candidate) => candidate.id));
  render();
} catch (error) {
  notice(error.message, true);
}
