import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { git } from "./checks.ts";

export async function withRepoLock<T>(root: string, operation: () => Promise<T>) {
  const release = await lockfile.lock(root, {
    lockfilePath: join(root, ".repo.lock"),
    stale: 10_000,
    retries: { retries: 80, factor: 1.2, minTimeout: 25, maxTimeout: 300 },
  });
  try {
    return await operation();
  } finally {
    await release();
  }
}

export async function removeShadow(main: string, directory: string) {
  const checkout = join(directory, "checkout");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await git(["worktree", "remove", "--force", checkout], main);
      break;
    } catch {
      if (attempt < 2) await delay(50 * (attempt + 1));
    }
  }
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await git(["worktree", "prune", "--expire", "now"], main);
}

function active(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export async function sweepShadows(root: string, main: string, prune = true) {
  for (const item of await readdir(root, { withFileTypes: true })) {
    if (!item.isDirectory()) continue;
    const owner = /^run-(\d+)-[A-Za-z0-9]{6}$/.exec(item.name);
    const legacy = /^run-[A-Za-z0-9]{6}$/.test(item.name);
    if (legacy || (owner && !active(Number(owner[1])))) await removeShadow(main, join(root, item.name));
  }
  const registered = () => readdir(join(main, ".git", "worktrees")).then(
    (entries) => entries.length > 0,
    (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
  );
  if (prune || await registered()) await git(["worktree", "prune", "--expire", "now"], main);
}
