import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetLoadedPersonaScopes, setLoadedPersonaScopes } from "../auth/persona-scopes.js";
import { runWithIdentity } from "../auth/request-identity.js";
import { idempotencyCache } from "../utils/idempotency.js";

vi.mock("../utils/graph-upload.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/graph-upload.js")>();
  return {
    ...actual,
    uploadLocalFileToDrive: vi.fn(async (opts: { targetFileName: string }) => ({
      id: "mock-id",
      name: opts.targetFileName,
      size: 123,
      webUrl: `https://example.sharepoint.com/${opts.targetFileName}`,
    })),
  };
});

const { handleUploadLocalFile } = await import("./upload-local-file.js");
const { uploadLocalFileToDrive } = await import("../utils/graph-upload.js");

describe("handleUploadLocalFile", () => {
  let root: string;
  const deps = () => ({
    sharedUploadsRoot: root,
    graphBaseUrl: "https://graph.microsoft.com/v1.0",
    getAccessToken: vi.fn(async () => "fake-token"),
  });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "drive-relay-tool-"));
    await mkdir(join(root, "ferdinand"), { recursive: true });
    await writeFile(join(root, "ferdinand", "beleg.pdf"), "%PDF-1.4 fake receipt content");
    setLoadedPersonaScopes({ ferdinand: { uploads: true }, conny: { uploads: false } });
    idempotencyCache.cleanup();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    resetLoadedPersonaScopes();
  });

  function asFerdinand<T>(fn: () => Promise<T>): Promise<T> {
    return runWithIdentity({ personaKey: "ferdinand", sub: "pat:ferdinand" }, fn);
  }

  function asOperator<T>(fn: () => Promise<T>): Promise<T> {
    return runWithIdentity({ personaKey: "__operator__", sub: "__operator__" }, fn);
  }

  it("returns 401-style error with no caller identity bound", async () => {
    const result = await handleUploadLocalFile(
      { file_name: "beleg.pdf", folder_path: "/Belege", confirm: true },
      deps(),
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/Unauthorized/);
  });

  it("returns 403-style error for a persona without upload scope", async () => {
    const result = await runWithIdentity({ personaKey: "conny", sub: "pat:conny" }, () =>
      handleUploadLocalFile(
        { file_name: "beleg.pdf", folder_path: "/Belege", confirm: true },
        deps(),
      ),
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/Forbidden/);
  });

  it("returns a preview and does not upload when confirm is false", async () => {
    const result = await asFerdinand(() =>
      handleUploadLocalFile(
        { file_name: "beleg.pdf", folder_path: "/Belege", confirm: false },
        deps(),
      ),
    );
    expect(result.content[0]?.text).toMatch(/Preview/);
    expect(uploadLocalFileToDrive).not.toHaveBeenCalled();
    // source file must still exist — nothing was uploaded or deleted
    await expect(readFile(join(root, "ferdinand", "beleg.pdf"))).resolves.toBeDefined();
  });

  it("uploads and deletes the source file by default on success", async () => {
    const result = await asFerdinand(() =>
      handleUploadLocalFile(
        { file_name: "beleg.pdf", folder_path: "/Belege", confirm: true },
        deps(),
      ),
    );
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toMatch(/uploaded successfully/);
    await expect(readFile(join(root, "ferdinand", "beleg.pdf"))).rejects.toThrow();
  });

  it("keeps the source file when keep_source is true", async () => {
    await asFerdinand(() =>
      handleUploadLocalFile(
        { file_name: "beleg.pdf", folder_path: "/Belege", confirm: true, keep_source: true },
        deps(),
      ),
    );
    await expect(readFile(join(root, "ferdinand", "beleg.pdf"))).resolves.toBeDefined();
  });

  it("leaves the source file in place when the upload fails", async () => {
    vi.mocked(uploadLocalFileToDrive).mockRejectedValueOnce(new Error("graph is down"));
    const result = await asFerdinand(() =>
      handleUploadLocalFile(
        { file_name: "beleg.pdf", folder_path: "/Belege", confirm: true },
        deps(),
      ),
    );
    expect(result.isError).toBe(true);
    await expect(readFile(join(root, "ferdinand", "beleg.pdf"))).resolves.toBeDefined();
  });

  it("caches by idempotency_key and does not upload twice", async () => {
    const call = () =>
      asFerdinand(() =>
        handleUploadLocalFile(
          {
            file_name: "beleg.pdf",
            folder_path: "/Belege",
            confirm: true,
            idempotency_key: "abc123",
          },
          deps(),
        ),
      );
    await call();
    await writeFile(join(root, "ferdinand", "beleg.pdf"), "recreated"); // simulate a retry with the file back
    await call();
    expect(uploadLocalFileToDrive).toHaveBeenCalledTimes(1);
  });

  it("scopes idempotency_key per persona (no cross-persona cache collision)", async () => {
    await asFerdinand(() =>
      handleUploadLocalFile(
        {
          file_name: "beleg.pdf",
          folder_path: "/Belege",
          confirm: true,
          idempotency_key: "shared-key",
        },
        deps(),
      ),
    );
    await writeFile(join(root, "conny", "beleg.pdf"), "conny's file").catch(async () => {
      await mkdir(join(root, "conny"), { recursive: true });
      await writeFile(join(root, "conny", "beleg.pdf"), "conny's file");
    });
    setLoadedPersonaScopes({ ferdinand: { uploads: true }, conny: { uploads: true } });
    await runWithIdentity({ personaKey: "conny", sub: "pat:conny" }, () =>
      handleUploadLocalFile(
        {
          file_name: "beleg.pdf",
          folder_path: "/Belege",
          confirm: true,
          idempotency_key: "shared-key",
        },
        deps(),
      ),
    );
    expect(uploadLocalFileToDrive).toHaveBeenCalledTimes(2);
  });

  it("rejects an operator call with no target_persona_key (no directory of its own)", async () => {
    const result = await asOperator(() =>
      handleUploadLocalFile(
        { file_name: "beleg.pdf", folder_path: "/Belege", confirm: true },
        deps(),
      ),
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/Forbidden/);
  });

  it("lets the operator identity target any persona's directory explicitly", async () => {
    const result = await asOperator(() =>
      handleUploadLocalFile(
        {
          file_name: "beleg.pdf",
          folder_path: "/Belege",
          confirm: true,
          target_persona_key: "ferdinand",
        },
        deps(),
      ),
    );
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toMatch(/uploaded successfully/);
  });

  it("ignores target_persona_key from a non-operator caller (cannot reach across personas)", async () => {
    await mkdir(join(root, "conny"), { recursive: true });
    await writeFile(join(root, "conny", "conny-only.pdf"), "conny's data");
    // ferdinand tries to read conny's file by setting target_persona_key —
    // must still resolve to ferdinand's own directory and fail (file not
    // present there), never conny's.
    const result = await asFerdinand(() =>
      handleUploadLocalFile(
        {
          file_name: "conny-only.pdf",
          folder_path: "/Belege",
          confirm: true,
          target_persona_key: "conny",
        },
        deps(),
      ),
    );
    expect(result.isError).toBe(true);
    expect(uploadLocalFileToDrive).not.toHaveBeenCalled();
  });

  it("refuses a symlink-escape file_name via the underlying safe-path check", async () => {
    const { symlink, writeFile: wf } = await import("node:fs/promises");
    const secretPath = join(root, "secret.txt");
    await wf(secretPath, "TOP SECRET");
    await symlink(secretPath, join(root, "ferdinand", "trap.pdf"));

    const result = await asFerdinand(() =>
      handleUploadLocalFile(
        { file_name: "trap.pdf", folder_path: "/Belege", confirm: true },
        deps(),
      ),
    );
    expect(result.isError).toBe(true);
    expect(uploadLocalFileToDrive).not.toHaveBeenCalled();
  });
});
