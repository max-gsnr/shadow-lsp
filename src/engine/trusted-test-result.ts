import { inspect } from "node:util";
import { publicError } from "./checks.ts";

export const trustedTestNames = [
  "tracks the number of queued tasks",
  "reports whether a task was accepted",
  "delivers tasks in FIFO order",
  "returns undefined when the queue is empty",
  "rejects new tasks at capacity",
] as const;

export const collectTrustedTestEvents = [
  '  const events = [];',
  '  const stream = run({ files: [job.testPath], isolation: "none" });',
  '  stream.on("data", ({ type, data }) => {',
  '    if (type === "test:pass" || type === "test:fail") {',
  '      const { testNumber, name, nesting, skip, todo, details } = data;',
  '      if (skip || todo || details.type !== "test") events.push(["unsupported"]);',
  '      else if (type === "test:pass") events.push(["pass", testNumber, name, nesting]);',
  '      else {',
  '        const error = details.error;',
  '        const cause = error?.cause;',
  '        if (error?.failureType === "testCodeFailure" && cause?.code === "ERR_ASSERTION" && cause.operator === "strictEqual") {',
  '          events.push(["fail", testNumber, name, nesting, cause.expected, cause.actual]);',
  '        } else events.push(["unsupported"]);',
  '      }',
  '    } else if (type === "test:plan") events.push(["plan", data.count, data.nesting]);',
  '    else if (type === "test:summary") {',
  '      const { tests, passed, failed, topLevel, suites, cancelled, skipped, todo } = data.counts;',
  '      events.push(["summary", data.success, tests, passed, failed, topLevel, suites, cancelled, skipped, todo]);',
  '    }',
  '  });',
  '  stream.on("end", () => {',
  '    parentPort.postMessage(events);',
  '    parentPort.close();',
  '  });',
];

function assertionValue(value: unknown) {
  return value === null || value === undefined || typeof value === "boolean" || typeof value === "number" ||
    typeof value === "string" && value.length <= 512 && !/[\r\n]/.test(value);
}

export function readTrustedTestResult(report: unknown, cwd: string) {
  const count = trustedTestNames.length;
  if (!Array.isArray(report) || report.length !== count + 2) return;
  const cases: { name: string; passed: boolean; detail?: string }[] = [];
  for (const [index, name] of trustedTestNames.entries()) {
    const row: unknown = report[index];
    if (!Array.isArray(row) || row[1] !== index + 1 || row[2] !== name || row[3] !== 0) return;
    if (row[0] === "pass" && row.length === 4) {
      cases.push({ name, passed: true });
    } else if (row[0] === "fail" && row.length === 6 && assertionValue(row[4]) && assertionValue(row[5]) && !Object.is(row[4], row[5])) {
      const display = (value: unknown) => inspect(value, { colors: false });
      const detail = publicError("Expected " + display(row[4]) + " / received " + display(row[5]), cwd).slice(0, 2048);
      cases.push({ name, passed: false, detail });
    } else return;
  }
  const failures = cases.filter(({ passed }) => !passed).length;
  const plan: unknown = report[count];
  const summary: unknown = report[count + 1];
  if (!Array.isArray(plan) || plan.length !== 3 || plan[0] !== "plan" || plan[1] !== count || plan[2] !== 0) return;
  const expected = ["summary", failures === 0, count, count - failures, failures, count, 0, 0, 0, 0];
  if (!Array.isArray(summary) || summary.length !== expected.length ||
      expected.some((value, index) => value !== summary[index])) return;
  return { passed: failures ? 0 : count, failed: failures, cases };
}
