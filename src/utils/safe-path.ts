import { type FileHandle, constants as fsConstants } from "node:fs/promises";
import { open, realpath } from "node:fs/promises";
import { join } from "node:path";

export class UnsafeFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeFileError";
  }
}

/** True if `value` contains a C0 control character (code point 0x00-0x1F). */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f) return true;
  }
  return false;
}

/**
 * Validates a caller-supplied file name: single path segment only, no
 * separators, no traversal, no Graph-reserved `:`, no control characters, no
 * empty/oversized names. Mirrors ms-mcp's `assertSafeFileName` — this service
 * has the identical class of risk (a caller-controlled name spliced into a
 * filesystem path) so the same character-class rejects apply.
 */
export function assertSafeFileName(name: string): string {
  if (typeof name !== "string" || name.length === 0) {
    throw new UnsafeFileError("file_name must be a non-empty string.");
  }
  if (name.length > 255) {
    throw new UnsafeFileError(`file_name must not exceed 255 characters: ${name.length} given.`);
  }
  if (name.includes("/")) {
    throw new UnsafeFileError(`file_name must not contain '/': ${name}`);
  }
  if (name.includes("\\")) {
    throw new UnsafeFileError(`file_name must not contain '\\': ${name}`);
  }
  if (name.includes(":")) {
    throw new UnsafeFileError(`file_name must not contain ':': ${name}`);
  }
  if (name === ".." || name === ".") {
    throw new UnsafeFileError(`file_name must not be '.' or '..': ${name}`);
  }
  if (hasControlChar(name)) {
    throw new UnsafeFileError(
      `file_name must not contain control characters: ${JSON.stringify(name)}`,
    );
  }
  // Reject a percent-encoded traversal/separator smuggled past the literal
  // checks above (e.g. "%2e%2e%2f") — decode and re-check the same class of
  // dangerous characters, tolerant of a lone '%' that is just a literal
  // character (mirrors ms-mcp's drive-path.ts lenientPercentDecode rationale).
  let decoded: string;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    decoded = name;
  }
  if (decoded !== name) {
    if (
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes(":") ||
      hasControlChar(decoded)
    ) {
      throw new UnsafeFileError(
        `file_name must not contain an encoded separator/control character: ${name}`,
      );
    }
  }
  return name;
}

export interface SafeFileHandle {
  handle: FileHandle;
  size: number;
  realPath: string;
}

/**
 * Resolves `fileName` strictly under `<sharedRoot>/<personaKey>/` and opens it
 * for reading, refusing anything that isn't a plain regular file actually
 * contained in that directory.
 *
 * Hardens against a malicious/compromised persona container (which runs as
 * root, see `docker exec agentfirm-gw-ferdinand id`) planting a symlink inside
 * its own upload subdirectory that points at an arbitrary host file (e.g.
 * another service's credential cache) — this process runs as a regular host
 * user and would happily read + upload whatever that symlink resolves to
 * unless explicitly blocked:
 *
 * 1. `assertSafeFileName` rejects any path separator, so `fileName` can only
 *    ever address a single entry directly inside the persona's directory —
 *    never an arbitrary absolute/relative path.
 * 2. The path is opened with `O_NOFOLLOW`: if the final path component is a
 *    symlink, `open()` throws `ELOOP` instead of following it. This is the
 *    core defense — it fails before any bytes are ever read.
 * 3. `fstat` on the opened handle additionally verifies the underlying inode
 *    is a regular file (not a FIFO/device/socket that happened to pass the
 *    NOFOLLOW open).
 * 4. `realpath` on the resolved path is checked to still be contained under
 *    the persona's own directory, as defense-in-depth against any traversal
 *    this function's own path construction might not have anticipated.
 */
export async function openSafeLocalFile(
  sharedRoot: string,
  personaKey: string,
  fileName: string,
): Promise<SafeFileHandle> {
  assertSafeFileName(fileName);
  assertSafePersonaKey(personaKey);

  const personaDir = join(sharedRoot, personaKey);
  const candidatePath = join(personaDir, fileName);

  let handle: FileHandle;
  try {
    handle = await open(candidatePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ELOOP") {
      throw new UnsafeFileError(`refusing to follow symlink: ${fileName}`);
    }
    if (err.code === "ENOENT") {
      throw new UnsafeFileError(`file not found: ${fileName}`);
    }
    throw error;
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new UnsafeFileError(`not a regular file: ${fileName}`);
    }

    const realPersonaDir = await realpath(personaDir);
    const realCandidate = await realpath(candidatePath);
    if (realCandidate !== join(realPersonaDir, fileName)) {
      throw new UnsafeFileError(`resolved path escapes persona directory: ${fileName}`);
    }

    return { handle, size: stat.size, realPath: realCandidate };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Validates the `persona_key` claim taken from the verified gateway JWT
 * before splicing it into a filesystem path. Same character class as
 * `assertSafeFileName` — this value is caller-influenced indirectly (an
 * operator/gateway config error, not the untrusted MCP caller itself, but
 * defense-in-depth costs nothing here).
 */
export function assertSafePersonaKey(personaKey: string): string {
  if (typeof personaKey !== "string" || personaKey.length === 0) {
    throw new UnsafeFileError("persona_key must be a non-empty string.");
  }
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(personaKey)) {
    throw new UnsafeFileError(`persona_key has an unexpected shape: ${personaKey}`);
  }
  return personaKey;
}
