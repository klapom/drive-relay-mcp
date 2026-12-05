/**
 * Minimal Microsoft Graph upload primitives. Unlike ms-mcp (dozens of tools,
 * needs the full Graph SDK + caching/circuit-breaker/coalescing middleware
 * chain), this service does exactly one write-only operation, so plain
 * `fetch` with a Bearer header is sufficient — no SDK client, no middleware.
 */

import { createLogger } from "./logger.js";
import { assertSafeFileName } from "./safe-path.js";

const logger = createLogger("graph-upload");

const MAX_SIMPLE_UPLOAD = 4 * 1024 * 1024; // 4 MB — Graph's simple-PUT ceiling
const DEFAULT_CHUNK_SIZE = 10 * 1024 * 1024; // 10 MB
const MAX_RETRIES = 3;

export interface DriveItem {
  id: string;
  name: string;
  size: number;
  webUrl: string;
}

export type ConflictBehavior = "fail" | "replace" | "rename";

async function graphFetch(url: string, accessToken: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      Authorization: `Bearer ${accessToken}`,
    },
  });
  return res;
}

async function assertOk(res: Response, context: string): Promise<void> {
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${context} failed with status ${res.status}: ${body}`);
  }
}

/** `/me/drive` or `/users/{userId}/drive` depending on whether a delegated mailbox is configured. */
export function resolveDrivePath(userId?: string): string {
  if (!userId || userId.trim() === "" || userId.trim().toLowerCase() === "me") {
    return "/me/drive";
  }
  return `/users/${encodeURIComponent(userId.trim())}/drive`;
}

export function joinFolderPath(folderPath: string, fileName: string): string {
  const trimmed = folderPath.replace(/\/+$/, "");
  const withLead = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return `${withLead}/${fileName}`;
}

/** Simple PUT upload for content at or below the 4 MB ceiling. */
export async function simpleUpload(
  graphBaseUrl: string,
  drivePath: string,
  destinationPath: string,
  data: Buffer,
  accessToken: string,
): Promise<DriveItem> {
  const url = `${graphBaseUrl}${drivePath}/root:${destinationPath}:/content`;
  const res = await graphFetch(url, accessToken, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Uint8Array(data),
  });
  await assertOk(res, "simple upload");
  const item = (await res.json()) as DriveItem;
  logger.info({ destinationPath, size: data.length }, "simple upload completed");
  return item;
}

async function createUploadSession(
  graphBaseUrl: string,
  drivePath: string,
  destinationPath: string,
  conflictBehavior: ConflictBehavior,
  accessToken: string,
): Promise<{ uploadUrl: string; expirationDateTime: string }> {
  const url = `${graphBaseUrl}${drivePath}/root:${destinationPath}:/createUploadSession`;
  const res = await graphFetch(url, accessToken, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": conflictBehavior } }),
  });
  await assertOk(res, "create upload session");
  return (await res.json()) as { uploadUrl: string; expirationDateTime: string };
}

async function uploadChunkWithRetry(
  uploadUrl: string,
  chunk: Buffer,
  startByte: number,
  totalSize: number,
): Promise<{ completed: boolean; driveItem?: DriveItem }> {
  const contentRange = `bytes ${startByte}-${startByte + chunk.length - 1}/${totalSize}`;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(uploadUrl, {
        method: "PUT",
        headers: {
          "Content-Length": String(chunk.length),
          "Content-Range": contentRange,
        },
        body: new Uint8Array(chunk),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`chunk upload failed with status ${res.status}: ${body}`);
      }
      const result = (await res.json()) as Partial<DriveItem> & { nextExpectedRanges?: string[] };
      if (result.id && result.name) {
        return {
          completed: true,
          driveItem: {
            id: result.id,
            name: result.name,
            size: result.size ?? 0,
            webUrl: result.webUrl ?? "",
          },
        };
      }
      return { completed: false };
    } catch (error) {
      if (attempt === MAX_RETRIES) throw error;
      const delayMs = 2 ** attempt * 1000;
      logger.warn({ attempt, delayMs, contentRange }, "chunk upload failed, retrying");
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error("chunk upload retry logic failed unexpectedly");
}

/** Chunked resumable upload for content above the 4 MB simple-PUT ceiling. */
export async function chunkedUpload(
  graphBaseUrl: string,
  drivePath: string,
  destinationPath: string,
  readChunk: (offset: number, length: number) => Promise<Buffer>,
  totalSize: number,
  conflictBehavior: ConflictBehavior,
  accessToken: string,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): Promise<DriveItem> {
  const session = await createUploadSession(
    graphBaseUrl,
    drivePath,
    destinationPath,
    conflictBehavior,
    accessToken,
  );

  let offset = 0;
  let driveItem: DriveItem | undefined;
  while (offset < totalSize) {
    const length = Math.min(chunkSize, totalSize - offset);
    const chunk = await readChunk(offset, length);
    const result = await uploadChunkWithRetry(session.uploadUrl, chunk, offset, totalSize);
    if (result.completed) {
      driveItem = result.driveItem;
      break;
    }
    offset += length;
  }

  if (!driveItem) {
    throw new Error("upload completed but no driveItem returned");
  }
  return driveItem;
}

/** Uploads a local file (already opened + validated by the caller) to `folderPath/targetFileName`. */
export async function uploadLocalFileToDrive(opts: {
  graphBaseUrl: string;
  drivePath: string;
  folderPath: string;
  targetFileName: string;
  totalSize: number;
  readAll: () => Promise<Buffer>;
  readChunk: (offset: number, length: number) => Promise<Buffer>;
  conflictBehavior: ConflictBehavior;
  accessToken: string;
}): Promise<DriveItem> {
  assertSafeFileName(opts.targetFileName);
  const destinationPath = joinFolderPath(opts.folderPath, opts.targetFileName);

  if (opts.totalSize <= MAX_SIMPLE_UPLOAD) {
    const data = await opts.readAll();
    return simpleUpload(opts.graphBaseUrl, opts.drivePath, destinationPath, data, opts.accessToken);
  }
  return chunkedUpload(
    opts.graphBaseUrl,
    opts.drivePath,
    destinationPath,
    opts.readChunk,
    opts.totalSize,
    opts.conflictBehavior,
    opts.accessToken,
  );
}
