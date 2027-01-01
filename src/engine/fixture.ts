import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sourceFile } from "./candidates.ts";
import { command } from "./checks.ts";

export const testFile = "test/task-queue.test.mjs";
const reviewedFiles = new Map([
  ["package.json", "748ef268b72fd946597268f78e463d970f65df06b1daf6b8ed14a5e45473ae94"],
  ["tsconfig.json", "b7aefb74c68de92b683cf2ae1456aa31e01e2e3a7a238db3721d07afd9f690fd"],
  [sourceFile, "eda86a3318121522ae3f1b6b9d8d1416c4346f7d8e32b487d4dfc126c715703a"],
  [testFile, "39b5ba8fb869f99120b6acf84e090c3f2cc651a3456a834b8e947cd0c53b94bf"],
]);
export const fixturePaths = [...reviewedFiles.keys()];

export async function normalizeFixtureLineEndings(directory: string) {
  await Promise.all(fixturePaths.map(async (path) => {
    const target = join(directory, path);
    const text = await readFile(target, "utf8");
    const normalized = text.replaceAll("\r\n", "\n");
    if (normalized !== text) await writeFile(target, normalized);
  }));
}

export async function readVerifiedFixture(template: string, main: string, commit: string) {
  const blobs = await Promise.all([...reviewedFiles].map(async ([path, expected]) => {
    const contents = await readFile(join(template, path), "utf8");
    const bytes = Buffer.from(contents.replaceAll("\r\n", "\n"));
    return { path, bytes, verified: createHash("sha256").update(bytes).digest("hex") === expected };
  })).catch(() => undefined);
  if (!blobs || blobs.some(({ verified }) => !verified)) return;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return;
  const tree = await command("git", ["ls-tree", "-r", "-z", commit], main);
  if (tree.code) return;
  const records = tree.stdout.split("\0").filter(Boolean);
  if (records.length !== blobs.length) return;
  const algorithm = commit.length === 64 ? "sha256" : "sha1";
  for (const { path, bytes } of blobs) {
    const hash = createHash(algorithm).update("blob " + bytes.length + "\0").update(bytes).digest("hex");
    if (!records.includes("100644 blob " + hash + "\t" + path)) return;
  }
  return new Map(blobs.map(({ path, bytes }) => [path, bytes.toString("utf8")]));
}
