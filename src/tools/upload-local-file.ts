import { rm } from "node:fs/promises";
import { canUpload, isUploadPathAllowed } from "../auth/persona-scopes.js";
import { getCallerIdentity } from "../auth/request-identity.js";
import { checkConfirmation, formatPreview } from "../utils/confirmation.js";
import { formatFileSize } from "../utils/file-size.js";
import {
  type ConflictBehavior,
  joinFolderPath,
  resolveDrivePath,
  uploadLocalFileToDrive,
} from "../utils/graph-upload.js";
import { idempotencyCache } from "../utils/idempotency.js";
import { createLogger } from "../utils/logger.js";
import { UnsafeFileError, assertSafeFileName, openSafeLocalFile } from "../utils/safe-path.js";

const logger = createLogger("tools:upload-local-file");
const TOOL_NAME = "upload_local_file";

export interface UploadLocalFileParams {
  file_name: string;
  folder_path: string;
  target_file_name?: string;
  confirm: boolean;
  idempotency_key?: string;
  keep_source?: boolean;
  graph_user_id?: string;
  /**
   * Which persona's shared-uploads subdirectory to read from. Only honored
   * for the operator identity (`__operator__`, the legacy AUTH_TOKEN
   * bearer) — a regular persona always reads its own directory regardless
   * of what it passes here, so this can never be used to reach across
   * personas. The operator identity has no directory of its own (it is not
   * a persona), so without an explicit target it cannot resolve one at
   * all — this mirrors ms-mcp's `user_id` override pattern for its
   * operator/god-mode identity.
   */
  target_persona_key?: string;
}

export interface ToolTextResult {
  [x: string]: unknown;
  content: [{ type: "text"; text: string }];
  isError?: boolean;
}

export interface UploadDeps {
  sharedUploadsRoot: string;
  graphBaseUrl: string;
  getAccessToken: () => Promise<string>;
}

class ForbiddenError extends Error {}
class UnauthorizedError extends Error {}

/**
 * Resolves which persona directory this call may read from.
 *
 * The operator identity (`__operator__`) is not itself a persona and has no
 * upload directory of its own — it must supply `target_persona_key`
 * explicitly (god-mode: can target ANY persona's directory, no scope check).
 * A regular persona identity always resolves to its OWN key regardless of
 * what `target_persona_key` it passes — that field is silently ignored for
 * non-operator callers so it can never be used to reach across personas.
 */
function requireAuthorizedPersona(targetPersonaKey: string | undefined): string {
  const identity = getCallerIdentity();
  if (!identity) {
    throw new UnauthorizedError("no authenticated caller identity");
  }
  if (identity.personaKey === "__operator__") {
    if (!targetPersonaKey) {
      throw new ForbiddenError(
        "operator identity requires an explicit target_persona_key (no directory of its own)",
      );
    }
    return targetPersonaKey;
  }
  if (!identity.personaKey || !canUpload(identity.personaKey)) {
    throw new ForbiddenError(`persona '${identity.personaKey}' is not authorized to upload`);
  }
  return identity.personaKey;
}

export async function handleUploadLocalFile(
  params: UploadLocalFileParams,
  deps: UploadDeps,
): Promise<ToolTextResult> {
  const startTime = Date.now();
  let personaKey: string;
  try {
    personaKey = requireAuthorizedPersona(params.target_persona_key);
  } catch (error) {
    const status = error instanceof UnauthorizedError ? 401 : 403;
    return {
      content: [
        {
          type: "text",
          text: `${status === 401 ? "Unauthorized" : "Forbidden"}: ${(error as Error).message}`,
        },
      ],
      isError: true,
    };
  }

  try {
    assertSafeFileName(params.file_name);
    const targetFileName = params.target_file_name
      ? assertSafeFileName(params.target_file_name)
      : params.file_name;

    // H19a-F1b: path lock. Checked before the local file is opened (and long before
    // the source could be deleted) and also for the confirm=false preview. The operator
    // identity is the legacy god-mode token and is not path-locked (as in ms-mcp).
    if (
      getCallerIdentity()?.personaKey !== "__operator__" &&
      !isUploadPathAllowed(personaKey, joinFolderPath(params.folder_path, targetFileName))
    ) {
      logger.warn({ personaKey, tool: TOOL_NAME }, "drive path denied");
      return {
        content: [
          {
            type: "text",
            text: `Forbidden: persona '${personaKey}' may not upload to this OneDrive location (drive path scope).`,
          },
        ],
        isError: true,
      };
    }

    const safeFile = await openSafeLocalFile(deps.sharedUploadsRoot, personaKey, params.file_name);

    const preview = checkConfirmation(
      "destructive",
      params.confirm,
      formatPreview("Upload local file to OneDrive", {
        "Source file": params.file_name,
        "Target path": `${params.folder_path}/${targetFileName}`,
        Size: formatFileSize(safeFile.size),
        "Keep source": params.keep_source ?? false,
      }),
    );
    if (preview) {
      await safeFile.handle.close();
      return { content: [{ type: "text", text: preview.message }] };
    }

    if (params.idempotency_key) {
      const cached = idempotencyCache.get(TOOL_NAME, params.idempotency_key, personaKey);
      if (cached !== undefined) {
        await safeFile.handle.close();
        return cached as ToolTextResult;
      }
    }

    const drivePath = resolveDrivePath(params.graph_user_id);
    const accessToken = await deps.getAccessToken();
    const conflictBehavior: ConflictBehavior = "replace";

    const driveItem = await uploadLocalFileToDrive({
      graphBaseUrl: deps.graphBaseUrl,
      drivePath,
      folderPath: params.folder_path,
      targetFileName,
      totalSize: safeFile.size,
      readAll: async () => {
        const buf = Buffer.alloc(safeFile.size);
        await safeFile.handle.read(buf, 0, safeFile.size, 0);
        return buf;
      },
      readChunk: async (offset, length) => {
        const buf = Buffer.alloc(length);
        await safeFile.handle.read(buf, 0, length, offset);
        return buf;
      },
      conflictBehavior,
      accessToken,
    });

    await safeFile.handle.close();

    if (!(params.keep_source ?? false)) {
      await rm(safeFile.realPath, { force: true }).catch((error) =>
        logger.warn(
          { error, path: safeFile.realPath },
          "failed to delete source after successful upload",
        ),
      );
    }

    const result: ToolTextResult = {
      content: [
        {
          type: "text",
          text: `File uploaded successfully.\n\nName: ${driveItem.name}\nID: ${driveItem.id}\nURL: ${driveItem.webUrl}`,
        },
      ],
    };

    if (params.idempotency_key) {
      idempotencyCache.set(TOOL_NAME, params.idempotency_key, result, personaKey);
    }

    logger.info(
      {
        personaKey,
        fileName: params.file_name,
        sizeBytes: safeFile.size,
        duration_ms: Date.now() - startTime,
      },
      "upload_local_file completed",
    );
    return result;
  } catch (error) {
    if (error instanceof UnsafeFileError) {
      return { content: [{ type: "text", text: `Rejected: ${error.message}` }], isError: true };
    }
    logger.warn({ error, duration_ms: Date.now() - startTime }, "upload_local_file failed");
    return {
      content: [
        {
          type: "text",
          text: `Upload failed: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}
