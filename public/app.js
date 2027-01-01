const $ = (id) => document.getElementById(id);
const cards = $("cards");
const steps = ["queued", "creating_worktree", "applying_patch", "running_lsp", "running_tests", "done"];
const labels = ["Queued", "Worktree", "Patch", "Diagnostics", "Tests", "Done"];
const timingKeys = ["worktreeMs", "patchMs", "lspMs", "testMs"];
const state = { workspace: null, selected: new Set(), results: new Map(), customPatch: "", busy: false, runId: null, unchanged: false };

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
  const response = await fetch(path, payload === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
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
  status.textContent = !workspace.clean ? "Uncommitted changes" : workspace.promoted ? "Promoted: " + workspace.promoted : workspace.untouched ? "Untouched / clean" : "Baseline changed";
  status.className = "pill " + (workspace.clean ? "good" : "bad");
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
  const baseline = workspace.baselineDiagnostics;
  $("baseline-errors").textContent = baseline.filter((item) => item.severity === "error").length + " errors";
  $("baseline-warnings").textContent = baseline.filter((item) => item.severity === "warning").length + " warnings";
  $("baseline-list").replaceChildren(...diagnosticsList(baseline));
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
  if (state.customPatch) entries.push({ id: "custom", name: "Custom Patch", description: "Your unified diff, executed in the Docker sandbox.", patch: state.customPatch });
  cards.replaceChildren(...entries.map((candidate) => {
    const result = state.results.get(candidate.id);
    const done = result?.step === "done";
    const failed = result?.step === "error";
    const active = result && !done && !failed;
    const passed = done && !result.diagnostics.some((item) => item.severity === "error") && result.tests.failed === 0;
    const testsFailed = done && result.tests.failed > 0;
    const tone = passed ? "good" : testsFailed || failed ? "bad" : done ? "warn" : active ? "live" : "muted";
    const card = el("article", "card " + (passed ? "card-good" : ""));
    const meta = el("div", "card-meta");
    const choice = el("label", "choice");
    const input = el("input");
    input.type = "checkbox";
    input.checked = state.selected.has(candidate.id);
    input.disabled = state.busy;
    input.setAttribute("aria-label", "Include " + candidate.name);
    input.addEventListener("change", () => {
      if (input.checked) state.selected.add(candidate.id);
      else state.selected.delete(candidate.id);
      renderControls();
    });
    choice.append(input, el("span", "mono", candidate.id === "custom" ? "CUSTOM" : "CANDIDATE " + candidate.id.toUpperCase()));
    const status = pill(tone, testsFailed ? "Tests failed" : done ? "Complete" : failed ? "Error" : active ? labels[steps.indexOf(result.step)] : "Ready");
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
    metrics.append(el("div", "metric-label mono", "DIAGNOSTIC DELTA"), numbers, metricsBottom);
    const timeline = el("ol", "timeline");
    const phase = steps.indexOf(result?.step);
    for (let i = 1; i <= 4; i++) {
      const phaseItem = el("li", phase > i ? "complete" : phase === i ? "current" : "");
      const timing = result?.timings?.[timingKeys[i - 1]];
      phaseItem.append(el("i"), el("span", "", labels[i]), el("code", "", timing !== undefined ? timing + "ms" : "—"));
      timeline.append(phaseItem);
    }
    card.append(meta, el("h3", "", candidate.name), el("p", "description", candidate.description), metrics, timeline);
    if (result?.message) card.append(el("p", "card-error", result.message));
    const panels = el("div", "panels");
    if (result?.diagnostics) {
      const list = el("ul", "diagnostic-list");
      list.append(...(result.diagnostics.length ? diagnosticsList(result.diagnostics) : [el("li", "", "No remaining TypeScript diagnostics.")]));
      if (result.delta) list.append(el("li", "mono", result.delta.fixedDiagnostics.length + " fixed · " + result.delta.newDiagnostics.length + " introduced"));
      panels.append(details(candidate.id + "-diagnostics", "TypeScript diagnostics", open, list));
    }
    if (result?.tests) {
      const list = el("ul", "test-list");
      list.append(...result.tests.cases.map((item) => el("li", item.passed ? "green-text" : "amber-text", (item.passed ? "✓ " : "× ") + item.name)));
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
      promote.disabled = testsFailed || state.busy || !state.unchanged || !state.workspace.untouched;
      if (testsFailed) promote.title = "All tests must pass before promotion";
      promote.addEventListener("click", () => promoteCandidate(candidate));
      card.append(promote);
    }
    return card;
  }));
}

function renderControls() {
  $("run").disabled = state.busy || !state.workspace?.untouched || !state.selected.size;
  $("reset").disabled = state.busy || !state.workspace?.clean;
  $("open-custom").disabled = state.busy || !state.workspace;
  $("open-custom").lastChild.textContent = state.customPatch ? " Edit custom patch" : " Custom patch";
}

function render() {
  renderWorkspace();
  renderControls();
  renderCards();
}

async function validate() {
  state.busy = true;
  state.unchanged = false;
  state.results.clear();
  render();
  notice("Creating isolated worktrees…");
  try {
    const body = { candidateIds: [...state.selected].filter((id) => id !== "custom") };
    if (state.selected.has("custom")) body.customPatch = state.customPatch;
    const { runId } = await api("/api/runs", body);
    state.runId = runId;
    await new Promise((resolve, reject) => {
      const stream = new EventSource("/api/runs/" + runId + "/stream");
      stream.onmessage = ({ data }) => {
        const message = JSON.parse(data);
        if (message.type === "candidate") {
          const { event } = message;
          state.results.set(event.candidateId, { ...state.results.get(event.candidateId), ...event });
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
    try { state.workspace = await api("/api/status"); } catch (error) { notice(error.message, true); }
    render();
  }
}

async function promoteCandidate(candidate) {
  state.busy = true;
  render();
  notice("Promoting and re-verifying " + candidate.name + "…");
  try {
    const result = await api("/api/runs/" + state.runId + "/promote/" + candidate.id, {});
    state.workspace = result.workspace;
    notice("Promoted " + candidate.name + " and re-verified main: " + result.tests.passed + " tests passed, " + result.tests.failed + " failed.", result.tests.failed > 0);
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
    state.workspace = await api("/api/reset", {});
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

$("open-custom").addEventListener("click", () => {
  $("patch").value = state.customPatch;
  $("remove-custom").hidden = !state.customPatch;
  $("custom-dialog").showModal();
});
$("close-custom").addEventListener("click", () => $("custom-dialog").close());
$("remove-custom").addEventListener("click", () => {
  state.customPatch = "";
  state.selected.delete("custom");
  state.results.delete("custom");
  $("custom-dialog").close();
  render();
});
$("custom-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!$("patch").value.trim()) return;
  state.customPatch = $("patch").value;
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
