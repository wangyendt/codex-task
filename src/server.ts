import { randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, lstatSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, join } from "node:path";
import { createModelCatalogReader, type ModelCatalog } from "./model-catalog.js";
import { dispatch } from "./api.js";
import { asCodexTaskError } from "./errors.js";
import { ensureDir } from "./fs-utils.js";
import { validateImageModel } from "./images.js";
import { audioExtension, AUDIO_REQUIRES_DIRECT_TEXT, MAX_MEDIA_FILE_BYTES, MAX_TOTAL_MEDIA_BYTES } from "./media.js";
import { appPaths } from "./paths.js";
import { scopesForServiceToken, type ServiceTokenScope } from "./service-tokens.js";
import type { CommonOptions, ReasoningEffort, TaskRequest, TaskResult } from "./types.js";

export type RemoteTaskRunner = (request: TaskRequest) => Promise<TaskResult>;

export interface CodexTaskServerOptions {
  host?: string | undefined;
  port?: number | undefined;
  token?: string | undefined;
  tokenRegistryPath?: string | undefined;
  maxConcurrency?: number | undefined;
  maxBodyBytes?: number | undefined;
  jobTtlMs?: number | undefined;
  run?: RemoteTaskRunner | undefined;
  readModels?: ((refresh?: boolean) => Promise<ModelCatalog>) | undefined;
}

export interface RunningCodexTaskServer {
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}

type RemoteJobStatus = "queued" | "running" | TaskResult["status"];

interface RemoteJob {
  jobId: string;
  kind: TaskRequest["kind"];
  backend: "direct" | "sdk";
  status: RemoteJobStatus;
  createdAt: string;
  updatedAt: string;
  controller: AbortController;
  result?: TaskResult | undefined;
  uploadDir?: string | undefined;
}

function backendForRequest(request: TaskRequest): "direct" | "sdk" {
  if (request.kind === "task" || request.kind === "resume") return "sdk";
  return request.options.backend ?? "direct";
}

function writeJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(`${JSON.stringify(value)}\n`);
}

interface ServicePrincipal {
  admin: boolean;
  scopes: Set<ServiceTokenScope>;
}

function sameToken(suppliedToken: string, expectedToken: string): boolean {
  const supplied = Buffer.from(suppliedToken);
  const expected = Buffer.from(expectedToken);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function authenticate(
  request: IncomingMessage,
  token: string | undefined,
  tokenRegistryPath: string | undefined,
): ServicePrincipal | undefined {
  if (!token) return { admin: true, scopes: new Set() };
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) return undefined;
  const supplied = header.slice("Bearer ".length);
  if (sameToken(supplied, token)) return { admin: true, scopes: new Set() };
  const scopes = tokenRegistryPath ? scopesForServiceToken(supplied, tokenRegistryPath) : undefined;
  return scopes ? { admin: false, scopes } : undefined;
}

function requestedTaskKind(method: string | undefined, path: string): TaskRequest["kind"] | undefined {
  if (method !== "POST") return undefined;
  if (path === "/v1/text") return "text";
  if (path === "/v1/image") return "image";
  if (path === "/v1/task") return "task";
  if (/^\/v1\/tasks\/[0-9a-f-]{36}\/resume$/i.test(path)) return "resume";
  return undefined;
}

function principalAllows(principal: ServicePrincipal, kind: TaskRequest["kind"]): boolean {
  if (principal.admin) return true;
  return (kind === "text" || kind === "image") && principal.scopes.has(kind);
}

function rejectScopedSdk(
  response: ServerResponse,
  principal: ServicePrincipal | undefined,
  body: Record<string, unknown>,
): boolean {
  if (principal?.admin === false && body["backend"] === "sdk") {
    writeJson(response, 403, {
      error: { code: "FORBIDDEN", message: "Scoped Service Tokens allow Direct requests only" },
    });
    return true;
  }
  return false;
}

function rejectUnsupportedAudio(response: ServerResponse, body: Record<string, unknown>): boolean {
  if (body["audios"] === undefined) return false;
  writeJson(response, 400, { error: { code: "USAGE_ERROR", message: AUDIO_REQUIRES_DIRECT_TEXT } });
  return true;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "::1" || /^127(?:\.\d{1,3}){3}$/.test(normalized);
}

async function readJson(request: IncomingMessage, maxBodyBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maxBodyBytes) throw new Error("REQUEST_TOO_LARGE");
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("INVALID_JSON_BODY");
  return value as Record<string, unknown>;
}

function remotePrompt(body: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof body["prompt"] === "string" && body["prompt"].trim()) parts.push(body["prompt"].trim());
  const promptFiles = body["promptFiles"];
  if (promptFiles !== undefined) {
    if (!Array.isArray(promptFiles) || promptFiles.length > 20) throw new Error("INVALID_PROMPT_FILES");
    for (const item of promptFiles) {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("INVALID_PROMPT_FILES");
      const record = item as Record<string, unknown>;
      const name = typeof record["name"] === "string" ? basename(record["name"]).trim() : "";
      const content = typeof record["content"] === "string" ? record["content"].trim() : "";
      if (!name || !content || name.length > 200) throw new Error("INVALID_PROMPT_FILES");
      parts.push(`--- BEGIN PROMPT FILE: ${name} ---\n${content}\n--- END PROMPT FILE ---`);
    }
  }
  if (parts.length === 0) throw new Error("MISSING_PROMPT");
  return parts.join("\n\n");
}

function remoteCommonOptions(body: Record<string, unknown>): CommonOptions {
  const reasoning = typeof body["reasoning"] === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(body["reasoning"])
    ? body["reasoning"] as ReasoningEffort
    : undefined;
  const timeoutMs = typeof body["timeoutMs"] === "number" && Number.isFinite(body["timeoutMs"]) && body["timeoutMs"] > 0
    ? body["timeoutMs"]
    : undefined;
  const retries = typeof body["retries"] === "number" && Number.isInteger(body["retries"]) && body["retries"] >= 0 && body["retries"] <= 10
    ? body["retries"]
    : undefined;
  const schema = body["schema"];
  const outputSchema = schema && typeof schema === "object" && !Array.isArray(schema)
    ? schema as Record<string, unknown>
    : undefined;
  return {
    ...(typeof body["model"] === "string" && body["model"].trim() ? { model: body["model"].trim() } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(typeof body["instructions"] === "string" && body["instructions"].trim() ? { instructions: body["instructions"].trim() } : {}),
    ...(outputSchema ? { outputSchema } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(retries !== undefined ? { retries } : {}),
  };
}

const IMAGE_EXTENSION: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

function decodeBase64(value: string, kind: "IMAGE" | "AUDIO"): Buffer {
  const compact = value.replace(/\s/g, "");
  if (!compact || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    throw new Error(`INVALID_${kind}_DATA`);
  }
  return Buffer.from(compact, "base64");
}

interface DecodedUpload {
  bytes: Buffer;
  extension: string;
}

function decodeUploads(
  items: unknown,
  kind: "IMAGE" | "AUDIO",
  extensionForMime: (mimeType: string) => string | undefined,
): { files: DecodedUpload[]; totalBytes: number } {
  if (items === undefined) return { files: [], totalBytes: 0 };
  if (!Array.isArray(items)) throw new Error(`INVALID_${kind}S`);
  const files: DecodedUpload[] = [];
  let totalBytes = 0;
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`INVALID_${kind}S`);
    const record = item as Record<string, unknown>;
    const mimeType = typeof record["mimeType"] === "string" ? record["mimeType"].toLowerCase() : "";
    const extension = extensionForMime(mimeType);
    if (!extension || typeof record["dataBase64"] !== "string") throw new Error(`INVALID_${kind}S`);
    const bytes = decodeBase64(record["dataBase64"], kind);
    if (bytes.length > MAX_MEDIA_FILE_BYTES) throw new Error(`${kind}_TOO_LARGE`);
    totalBytes += bytes.length;
    if (totalBytes > MAX_TOTAL_MEDIA_BYTES) throw new Error(`${kind}S_TOO_LARGE`);
    files.push({ bytes, extension });
  }
  return { files, totalBytes };
}

function materializeMedia(jobId: string, body: Record<string, unknown>): {
  imagePaths: string[];
  audioPaths: string[];
  uploadDir?: string;
} {
  const images = decodeUploads(body["images"], "IMAGE", (mime) => Object.hasOwn(IMAGE_EXTENSION, mime) ? IMAGE_EXTENSION[mime] : undefined);
  const audios = decodeUploads(body["audios"], "AUDIO", audioExtension);
  if (images.totalBytes + audios.totalBytes > MAX_TOTAL_MEDIA_BYTES) throw new Error("MEDIA_TOO_LARGE");
  if (!images.files.length && !audios.files.length) return { imagePaths: [], audioPaths: [] };

  const uploadDir = join(appPaths().tempDir, "server", jobId);
  const inputDir = join(uploadDir, "inputs");
  const writeUploads = (files: DecodedUpload[], prefix: string): string[] => files.map(({ bytes, extension }, index) => {
    const path = join(inputDir, `${prefix}-${index + 1}${extension}`);
    writeFileSync(path, bytes, { mode: 0o600 });
    return path;
  });
  try {
    ensureDir(inputDir);
    return { imagePaths: writeUploads(images.files, "image"), audioPaths: writeUploads(audios.files, "audio"), uploadDir };
  } catch (error) {
    rmSync(uploadDir, { recursive: true, force: true });
    throw error;
  }
}

function removeExpiredUploadDirectories(ttlMs: number): void {
  const root = join(appPaths().tempDir, "server");
  if (!existsSync(root)) return;
  const cutoff = Date.now() - ttlMs;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(entry.name)) continue;
    const path = join(root, entry.name);
    try {
      if (lstatSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true });
    } catch {
      // A concurrent cleanup or permissions issue must not prevent service startup.
    }
  }
}

function publicResult(job: RemoteJob, result: TaskResult): Record<string, unknown> {
  return {
    ...result,
    artifacts: result.artifacts.map(({ path: _path, ...artifact }, index) => ({
      ...artifact,
      downloadUrl: `/v1/jobs/${job.jobId}/artifacts/${index}`,
    })),
  };
}

function jobSnapshot(job: RemoteJob): Record<string, unknown> {
  return {
    jobId: job.jobId,
    kind: job.kind,
    status: job.status,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...(job.result ? { result: publicResult(job, job.result) } : {}),
  };
}

function cancelledResult(job: RemoteJob): TaskResult {
  return {
    status: "cancelled",
    taskId: job.jobId,
    backend: job.backend,
    artifacts: [],
    error: {
      code: "CANCELLED",
      message: "Remote job was cancelled",
      retryable: false,
    },
  };
}

export async function startCodexTaskServer(
  options: CodexTaskServerOptions = {},
): Promise<RunningCodexTaskServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 7777;
  if (!isLoopbackHost(host) && !options.token?.trim()) {
    throw new Error("A non-loopback listener requires a Service Token");
  }
  const run = options.run ?? dispatch;
  const maxBodyBytes = options.maxBodyBytes ?? 72 * 1024 * 1024;
  const jobTtlMs = options.jobTtlMs ?? 24 * 60 * 60 * 1000;
  if (!Number.isFinite(jobTtlMs) || jobTtlMs < 1) throw new Error("jobTtlMs must be positive");
  removeExpiredUploadDirectories(jobTtlMs);
  const maxConcurrency = options.maxConcurrency ?? 2;
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 16) {
    throw new Error("maxConcurrency must be an integer from 1 to 16");
  }
  const jobs = new Map<string, RemoteJob>();
  const pending: Array<{ job: RemoteJob; request: TaskRequest }> = [];
  let active = 0;

  const scheduleExpiry = (job: RemoteJob): void => {
    const expiry = setTimeout(() => jobs.delete(job.jobId), jobTtlMs);
    expiry.unref();
  };

  const drain = (): void => {
    while (active < maxConcurrency && pending.length > 0) {
      const next = pending.shift();
      if (!next) return;
      const { job, request: taskRequest } = next;
      active += 1;
      job.status = "running";
      job.updatedAt = new Date().toISOString();
      void run(taskRequest)
        .then((result) => {
          if (job.status === "cancelled") return;
          job.status = result.status;
          job.result = result;
          job.updatedAt = new Date().toISOString();
        })
        .catch((error: unknown) => {
          if (job.status === "cancelled") return;
          const normalized = asCodexTaskError(error);
          job.status = "failed";
          job.result = {
            status: "failed",
            taskId: randomUUID(),
            backend: backendForRequest(taskRequest),
            artifacts: [],
            error: {
              code: normalized.code,
              message: normalized.message,
              retryable: normalized.retryable,
            },
          };
          job.updatedAt = new Date().toISOString();
        })
        .finally(() => {
          if (job.uploadDir) rmSync(job.uploadDir, { recursive: true, force: true });
          active -= 1;
          scheduleExpiry(job);
          drain();
        });
    }
  };

  const execute = (job: RemoteJob, taskRequest: TaskRequest): void => {
    const requestWithSignal = {
      ...taskRequest,
      options: { ...taskRequest.options, signal: job.controller.signal },
    } as TaskRequest;
    pending.push({ job, request: requestWithSignal });
    queueMicrotask(drain);
  };

  const readModels = options.readModels ?? createModelCatalogReader();
  const server = createServer((request, response) => {
    void (async () => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    if (request.method === "GET" && url.pathname === "/healthz") {
      writeJson(response, 200, { ok: true, service: "codex-task" });
      return;
    }
    const principal = url.pathname.startsWith("/v1/")
      ? authenticate(request, options.token, options.tokenRegistryPath)
      : undefined;
    if (url.pathname.startsWith("/v1/") && !principal) {
      writeJson(response, 401, {
        error: { code: "UNAUTHORIZED", message: "A valid Bearer token is required" },
      });
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/models") {
      const catalog = await readModels(url.searchParams.get("refresh") === "true");
      writeJson(response, catalog.models.length ? 200 : 503, catalog);
      return;
    }
    const requestedKind = requestedTaskKind(request.method, url.pathname);
    if (principal && requestedKind && !principalAllows(principal, requestedKind)) {
      writeJson(response, 403, {
        error: { code: "FORBIDDEN", message: `Service Token does not allow ${requestedKind} requests` },
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/text") {
      let body: Record<string, unknown>;
      let uploadDir: string | undefined;
      try {
        body = await readJson(request, maxBodyBytes);
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === "REQUEST_TOO_LARGE";
        writeJson(response, tooLarge ? 413 : 400, {
          error: {
            code: tooLarge ? "REQUEST_TOO_LARGE" : "INVALID_REQUEST",
            message: tooLarge ? "Request body exceeds the configured limit" : "Request body must be valid JSON",
          },
        });
        return;
      }
      if (rejectScopedSdk(response, principal, body)) return;
      if (body["backend"] === "sdk" && rejectUnsupportedAudio(response, body)) return;
      try {
        const prompt = remotePrompt(body);
        const now = new Date().toISOString();
        const job: RemoteJob = {
          jobId: randomUUID(),
          kind: "text",
          backend: body["backend"] === "sdk" ? "sdk" : "direct",
          status: "queued",
          createdAt: now,
          updatedAt: now,
          controller: new AbortController(),
        };
        const uploaded = materializeMedia(job.jobId, body);
        uploadDir = uploaded.uploadDir;
        job.uploadDir = uploadDir;
        const backend = body["backend"] === "sdk" ? "sdk" : "direct";
        const taskRequest: TaskRequest = {
          kind: "text",
          options: {
            ...remoteCommonOptions(body),
            prompt,
            imagePaths: uploaded.imagePaths,
            audioPaths: uploaded.audioPaths,
            backend,
            ...(typeof body["workingDirectory"] === "string" ? { workingDirectory: body["workingDirectory"] } : {}),
          },
        };
        jobs.set(job.jobId, job);
        execute(job, taskRequest);
        writeJson(response, 202, {
          jobId: job.jobId,
          status: "queued",
          statusUrl: `/v1/jobs/${job.jobId}`,
        });
      } catch (error) {
        if (uploadDir) rmSync(uploadDir, { recursive: true, force: true });
        const message = error instanceof Error ? error.message : "INVALID_REQUEST";
        writeJson(response, 400, {
          error: { code: message, message: "Text request is invalid" },
        });
      }
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/image") {
      let body: Record<string, unknown>;
      try {
        body = await readJson(request, maxBodyBytes);
        if (rejectScopedSdk(response, principal, body)) return;
        if (rejectUnsupportedAudio(response, body)) return;
        const imageModel = validateImageModel(body["imageModel"], body["backend"] === "sdk" ? "sdk" : "direct");
        const prompt = remotePrompt(body);
        const now = new Date().toISOString();
        const job: RemoteJob = {
          jobId: randomUUID(),
          kind: "image",
          backend: body["backend"] === "sdk" ? "sdk" : "direct",
          status: "queued",
          createdAt: now,
          updatedAt: now,
          controller: new AbortController(),
        };
        const uploaded = materializeMedia(job.jobId, body);
        job.uploadDir = uploaded.uploadDir;
        const taskRequest: TaskRequest = {
          kind: "image",
          options: {
            ...remoteCommonOptions(body),
            prompt,
            imagePaths: uploaded.imagePaths,
            backend: body["backend"] === "sdk" ? "sdk" : "direct",
            temporary: true,
            ...(imageModel !== undefined ? { imageModel } : {}),
            ...(typeof body["workingDirectory"] === "string" ? { workingDirectory: body["workingDirectory"] } : {}),
            ...(typeof body["count"] === "number" ? { count: body["count"] } : {}),
            ...(typeof body["concurrency"] === "number" ? { concurrency: body["concurrency"] } : {}),
            ...(typeof body["size"] === "string" ? { size: body["size"] } : {}),
            ...(typeof body["quality"] === "string" ? { quality: body["quality"] as "auto" | "low" | "medium" | "high" } : {}),
            ...(typeof body["background"] === "string" ? { background: body["background"] as "auto" | "opaque" | "transparent" } : {}),
          },
        };
        jobs.set(job.jobId, job);
        execute(job, taskRequest);
        writeJson(response, 202, {
          jobId: job.jobId,
          status: "queued",
          statusUrl: `/v1/jobs/${job.jobId}`,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "INVALID_REQUEST";
        writeJson(response, message === "REQUEST_TOO_LARGE" ? 413 : 400, {
          error: { code: message, message: "Image request is invalid" },
        });
      }
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/task") {
      try {
        const body = await readJson(request, maxBodyBytes);
        if (rejectUnsupportedAudio(response, body)) return;
        const prompt = remotePrompt(body);
        const now = new Date().toISOString();
        const job: RemoteJob = {
          jobId: randomUUID(),
          kind: "task",
          backend: "sdk",
          status: "queued",
          createdAt: now,
          updatedAt: now,
          controller: new AbortController(),
        };
        const uploaded = materializeMedia(job.jobId, body);
        job.uploadDir = uploaded.uploadDir;
        const sandbox = body["sandboxMode"];
        const sandboxMode = sandbox === "read-only" || sandbox === "workspace-write" || sandbox === "danger-full-access"
          ? sandbox
          : undefined;
        const taskRequest: TaskRequest = {
          kind: "task",
          options: {
            ...remoteCommonOptions(body),
            prompt,
            imagePaths: uploaded.imagePaths,
            backend: "sdk",
            ...(typeof body["workingDirectory"] === "string" ? { workingDirectory: body["workingDirectory"] } : {}),
            ...(sandboxMode ? { sandboxMode } : {}),
            ...(typeof body["networkAccess"] === "boolean" ? { networkAccess: body["networkAccess"] } : {}),
            ...(typeof body["noFollowup"] === "boolean" ? { noFollowup: body["noFollowup"] } : {}),
          },
        };
        jobs.set(job.jobId, job);
        execute(job, taskRequest);
        writeJson(response, 202, {
          jobId: job.jobId,
          status: "queued",
          statusUrl: `/v1/jobs/${job.jobId}`,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "INVALID_REQUEST";
        writeJson(response, message === "REQUEST_TOO_LARGE" ? 413 : 400, {
          error: { code: message, message: "Workspace task request is invalid" },
        });
      }
      return;
    }
    const resumeMatch = request.method === "POST"
      ? url.pathname.match(/^\/v1\/tasks\/([0-9a-f-]{36})\/resume$/i)
      : null;
    if (resumeMatch) {
      try {
        const body = await readJson(request, maxBodyBytes);
        if (rejectUnsupportedAudio(response, body)) return;
        const answer = remotePrompt(body);
        const now = new Date().toISOString();
        const job: RemoteJob = {
          jobId: randomUUID(),
          kind: "resume",
          backend: "sdk",
          status: "queued",
          createdAt: now,
          updatedAt: now,
          controller: new AbortController(),
        };
        const uploaded = materializeMedia(job.jobId, body);
        job.uploadDir = uploaded.uploadDir;
        const taskRequest: TaskRequest = {
          kind: "resume",
          options: {
            ...remoteCommonOptions(body),
            taskId: resumeMatch[1] ?? "",
            answer,
            imagePaths: uploaded.imagePaths,
            ...(typeof body["noFollowup"] === "boolean" ? { noFollowup: body["noFollowup"] } : {}),
          },
        };
        jobs.set(job.jobId, job);
        execute(job, taskRequest);
        writeJson(response, 202, {
          jobId: job.jobId,
          status: "queued",
          statusUrl: `/v1/jobs/${job.jobId}`,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "INVALID_REQUEST";
        writeJson(response, message === "REQUEST_TOO_LARGE" ? 413 : 400, {
          error: { code: message, message: "Resume request is invalid" },
        });
      }
      return;
    }
    const cancelMatch = request.method === "POST"
      ? url.pathname.match(/^\/v1\/jobs\/([0-9a-f-]{36})\/cancel$/i)
      : null;
    if (cancelMatch) {
      const job = jobs.get(cancelMatch[1] ?? "");
      if (!job) {
        writeJson(response, 404, { error: { code: "JOB_NOT_FOUND", message: "Remote job not found" } });
        return;
      }
      if (principal && !principalAllows(principal, job.kind)) {
        writeJson(response, 403, {
          error: { code: "FORBIDDEN", message: `Service Token does not allow ${job.kind} requests` },
        });
        return;
      }
      if (job.status === "queued" || job.status === "running") {
        const pendingIndex = pending.findIndex((entry) => entry.job.jobId === job.jobId);
        if (pendingIndex >= 0) pending.splice(pendingIndex, 1);
        job.controller.abort();
        job.status = "cancelled";
        job.result = cancelledResult(job);
        job.updatedAt = new Date().toISOString();
        if (pendingIndex >= 0) {
          if (job.uploadDir) rmSync(job.uploadDir, { recursive: true, force: true });
          scheduleExpiry(job);
          queueMicrotask(drain);
        }
      }
      writeJson(response, 200, jobSnapshot(job));
      return;
    }
    const jobMatch = request.method === "GET" ? url.pathname.match(/^\/v1\/jobs\/([0-9a-f-]{36})$/i) : null;
    if (jobMatch) {
      const job = jobs.get(jobMatch[1] ?? "");
      if (!job) {
        writeJson(response, 404, { error: { code: "JOB_NOT_FOUND", message: "Remote job not found" } });
        return;
      }
      writeJson(response, 200, jobSnapshot(job));
      return;
    }
    const artifactMatch = request.method === "GET"
      ? url.pathname.match(/^\/v1\/jobs\/([0-9a-f-]{36})\/artifacts\/(\d+)$/i)
      : null;
    if (artifactMatch) {
      const job = jobs.get(artifactMatch[1] ?? "");
      const index = Number(artifactMatch[2]);
      const artifact = job?.result?.artifacts[index];
      if (!artifact || !existsSync(artifact.path)) {
        writeJson(response, 404, { error: { code: "ARTIFACT_NOT_FOUND", message: "Artifact not found" } });
        return;
      }
      const stat = statSync(artifact.path);
      response.writeHead(200, {
        "content-type": artifact.mimeType ?? "application/octet-stream",
        "content-length": stat.size,
        "content-disposition": `attachment; filename="${basename(artifact.path).replace(/[^a-zA-Z0-9._-]/g, "-")}"`,
        "cache-control": "private, no-store",
      });
      createReadStream(artifact.path).pipe(response);
      return;
    }
    writeJson(response, 404, { error: { code: "NOT_FOUND", message: "Route not found" } });
    })().catch((error: unknown) => {
      const normalized = asCodexTaskError(error);
      writeJson(response, 500, { error: { code: normalized.code, message: normalized.message } });
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    host,
    port: address.port,
    url: `http://${host.includes(":") ? `[${host}]` : host}:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
