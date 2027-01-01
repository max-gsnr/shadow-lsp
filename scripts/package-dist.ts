import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixturePaths } from "../src/engine/fixture.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = join(root, "dist");
await rm(dist, { recursive: true, force: true });
await mkdir(dist);
execFileSync(process.execPath, [
  join(root, "node_modules/typescript/bin/tsc"), "--project", join(root, "tsconfig.build.json"),
], { stdio: "inherit", cwd: root });

const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
manifest.scripts = { start: "node src/server.js", cli: "node src/cli.js" };
await writeFile(join(dist, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
await Promise.all(["package-lock.json", "public", "sample-template"].map(
  (path) => cp(join(root, path), join(dist, path), { recursive: true }),
));
await Promise.all(fixturePaths.map(async (path) => {
  const target = join(dist, "sample-template", path);
  const contents = await readFile(target, "utf8");
  await writeFile(target, contents.replaceAll("\r\n", "\n"));
}));
