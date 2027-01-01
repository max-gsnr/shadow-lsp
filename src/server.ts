import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { Candidate } from "./engine/candidates.ts";
import { dockerAvailable, dockerRequired, projectRoot, publicError } from "./engine/checks.ts";
import { maxPatchBytes, Workspace } from "./engine/workspace.ts";
import type { CandidateEvent, Validation } from "./engine/workspace.ts";

type FeedEvent = { type: "candidate"; event: CandidateEvent } | { type: "complete"; mainUntouched: boolean } | { type: "failed"; message: string };
type Run = { candidates: Candidate[]; events: FeedEvent[]; clients: Set<ServerResponse>; validation?: Validation; finished: boolean };

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const port = Number(process.env.PORT ?? "3000");
const host = process.env.HOST ?? "127.0.0.1";
const apiToken = process.env.SHADOWLSP_API_TOKEN;
if (!["127.0.0.1", "localhost", "::1"].includes(host) && !apiToken?.trim()) {
  throw new Error("SHADOWLSP_API_TOKEN is required when HOST is non-loopback");
}
const authorization = apiToken?.trim() ? Buffer.from("Bearer " + apiToken) : null;
const workspace = await Workspace.open();
const runs = new Map<string, Run>();
const files: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
};
const send = (res: ServerResponse, status: number, data: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
};

async function readBody(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") throw new HttpError(415, "Use application/json");
  const tooLarge = () => {
    req.resume();
    return new HttpError(413, "Request is too large. Custom patches are limited to 32 KiB.");
  };
  const maxBodyBytes = maxPatchBytes * 6 + 8192;
  if (Number(req.headers["content-length"]) > maxBodyBytes) throw tooLarge();
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    body += chunk;
    if (Buffer.byteLength(body) > maxBodyBytes) throw tooLarge();
  }
  try {
    const value = JSON.parse(body);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as { candidateIds?: string[]; customPatch?: string; force?: unknown };
  } catch {
    throw new HttpError(400, "Expected a JSON object");
  }
}

const frame = (event: FeedEvent) => "data: " + JSON.stringify(event) + "\n\n";

function broadcast(run: Run, event: FeedEvent) {
  run.events.push(event);
  if (event.type !== "candidate") run.finished = true;
  for (const client of run.clients) {
    client.write(frame(event));
    if (run.finished) client.end();
  }
  if (run.finished) run.clients.clear();
}

const server = createServer(async (req, res) => {
  const path = req.url?.split("?")[0] ?? "/";
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  try {
    if (req.method === "POST" && authorization) {
      const provided = Buffer.from(req.headers.authorization ?? "");
      if (provided.length !== authorization.length || !timingSafeEqual(provided, authorization)) {
        res.setHeader("WWW-Authenticate", "Bearer");
        throw new HttpError(401, "A valid bearer token is required");
      }
    }
    if (req.method === "GET" && path === "/api/status") {
      const [status, available] = await Promise.all([workspace.getMainWorkspaceStatus(), dockerAvailable()]);
      return send(res, 200, { ...status, customPatch: { available, maxBytes: maxPatchBytes, message: available ? "Docker sandbox ready" : dockerRequired } });
    }
    if (req.method === "GET" && path === "/api/workspace/files") {
      return send(res, 200, await workspace.getWorkspaceFiles());
    }
    if (req.method === "GET" && path === "/favicon.ico") {
      res.writeHead(204, { "Cache-Control": "public, max-age=86400" });
      return res.end();
    }
    if (req.method === "POST" && path === "/api/runs") {
      const body = await readBody(req);
      let candidates: Candidate[];
      try {
        candidates = workspace.select(body.candidateIds ?? [], body.customPatch);
      } catch (error) {
        throw new HttpError(400, publicError(error));
      }
      if (body.customPatch !== undefined && !await dockerAvailable()) throw new HttpError(503, dockerRequired);
      if ([...runs.values()].some((run) => !run.finished)) throw new HttpError(409, "Validation is already running");
      if (runs.size >= 20) {
        const oldest = runs.keys().next().value;
        if (oldest) runs.delete(oldest);
      }
      const runId = randomUUID();
      const run: Run = { candidates, events: [], clients: new Set(), finished: false };
      runs.set(runId, run);
      void workspace.runCandidates(candidates, (event) => broadcast(run, { type: "candidate", event }))
        .then((validation) => {
          run.validation = validation;
          broadcast(run, { type: "complete", mainUntouched: validation.mainUntouched });
        })
        .catch((error: unknown) => broadcast(run, { type: "failed", message: publicError(error) }));
      return send(res, 202, { runId });
    }
    const stream = /^\/api\/runs\/([^/]+)\/stream$/.exec(path);
    if (req.method === "GET" && stream) {
      const run = runs.get(stream[1]);
      if (!run) throw new HttpError(404, "Run not found");
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
      res.flushHeaders();
      for (const event of run.events) res.write(frame(event));
      if (run.finished) return res.end();
      run.clients.add(res);
      res.on("close", () => run.clients.delete(res));
      return;
    }
    const promotion = /^\/api\/runs\/([^/]+)\/promote\/([^/]+)$/.exec(path);
    if (req.method === "POST" && promotion) {
      const body = await readBody(req);
      const run = runs.get(promotion[1]);
      const candidate = run?.candidates.find((item) => item.id === promotion[2]);
      if (!run || !candidate) throw new HttpError(404, "Candidate or run not found");
      if (!run.validation) throw new HttpError(409, "This run has not completed validation");
      try {
        return send(res, 200, await workspace.promoteCandidate(candidate, run.validation, { force: body.force === true }));
      } catch (error) {
        throw new HttpError(409, publicError(error));
      }
    }
    if (req.method === "POST" && path === "/api/reset") {
      await readBody(req);
      try {
        const status = await workspace.resetMainWorkspace();
        runs.clear();
        return send(res, 200, status);
      } catch (error) {
        throw new HttpError(409, publicError(error));
      }
    }
    if (req.method === "GET" && Object.hasOwn(files, path)) {
      const [filename, contentType] = files[path];
      const body = await readFile(join(projectRoot, "public", filename));
      res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-cache" });
      return res.end(body);
    }
    return send(res, 404, { error: "Not found" });
  } catch (error) {
    if (error instanceof HttpError) return send(res, error.status, { error: error.message });
    console.error(error);
    return send(res, 500, { error: "Unexpected server error" });
  }
});

server.listen(port, host, () => {
  const bound = server.address();
  console.log("ShadowLSP listening on http://" + host + ":" + (typeof bound === "object" && bound ? bound.port : port));
});
