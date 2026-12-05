/**
 * H19a-F1b / Akzeptanz A7: per-identity OneDrive path lock for upload_local_file.
 * `immoexpert` has `driveAllow` (house folders), `ferdinand` has `driveDeny` (the same
 * folders). Every refusal must leave the source file in place and call Graph zero times;
 * every counter-probe (the allowed twin of the refused call) must upload.
 */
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

const HAEUSER = ["99_Forth", "99_Herrieden", "99_Wolfratshausen", "99_Immobilien_alle"];
const FIRMA_BELEGE = "02. PommerITConsultingGmbH/03. Dokumente/Belege";

describe("upload_local_file path lock (A7)", () => {
  let root: string;
  const deps = () => ({
    sharedUploadsRoot: root,
    graphBaseUrl: "https://graph.microsoft.com/v1.0",
    getAccessToken: vi.fn(async () => "fake-token"),
  });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "drive-relay-lock-"));
    for (const p of ["ferdinand", "immoexpert", "alt"]) {
      await mkdir(join(root, p), { recursive: true });
      await writeFile(join(root, p, "beleg.pdf"), "%PDF-1.4 fake");
    }
    setLoadedPersonaScopes({
      immoexpert: { uploads: true, driveAllow: HAEUSER },
      ferdinand: { uploads: true, driveDeny: HAEUSER },
      alt: { uploads: true },
    });
    idempotencyCache.cleanup();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    resetLoadedPersonaScopes();
  });

  const upload = (persona: string, folder_path: string, extra: Record<string, unknown> = {}) =>
    runWithIdentity({ personaKey: persona, sub: `pat:${persona}` }, () =>
      handleUploadLocalFile(
        { file_name: "beleg.pdf", folder_path, confirm: true, keep_source: true, ...extra },
        deps(),
      ),
    );

  async function expectRefused(persona: string, folder: string, extra?: Record<string, unknown>) {
    const r = await upload(persona, folder, extra);
    expect(r.isError, `${persona} -> ${folder}`).toBe(true);
    expect(r.content[0]?.text).toMatch(/Forbidden.*drive path scope/u);
    expect(uploadLocalFileToDrive).not.toHaveBeenCalled();
  }

  async function expectUploaded(persona: string, folder: string) {
    const r = await upload(persona, folder);
    expect(r.isError, `${persona} -> ${folder}`).toBeUndefined();
    expect(uploadLocalFileToDrive).toHaveBeenCalledTimes(1);
    vi.clearAllMocks();
  }

  it("immoexpert: Firmen-Belegordner verweigert", async () => {
    await expectRefused("immoexpert", `${FIRMA_BELEGE}/2027_01`);
    await expectRefused("immoexpert", `/${FIRMA_BELEGE}/2027_01`);
  });

  it("immoexpert: ..-Umweg aus dem Haus in den Firmenordner verweigert", async () => {
    await expectRefused("immoexpert", `99_Forth/Belege/../../${FIRMA_BELEGE}/2027_01`);
    await expectRefused("immoexpert", `99_Forth/%2e%2e/${FIRMA_BELEGE}`);
    await expectRefused("immoexpert", `99_Forth/%252e%252e/${FIRMA_BELEGE}`);
    await expectRefused("immoexpert", "99_Forth\\..\\02");
  });

  it("immoexpert: Nachbarpräfix 99_Forth2 und Wurzel verweigert", async () => {
    await expectRefused("immoexpert", "99_Forth2");
    await expectRefused("immoexpert", "99_Forth2/x");
    await expectRefused("immoexpert", "/");
    await expectRefused("immoexpert", "99_Fort");
  });

  it("immoexpert: Haus-Belegordner erlaubt (Gegenprobe), auch Groß/klein und NFD", async () => {
    await expectUploaded("immoexpert", "99_Forth/Belege/2027");
    await expectUploaded("immoexpert", "/99_Forth/Belege/2027/");
    await expectUploaded("immoexpert", "99_FORTH/belege");
    await expectUploaded("immoexpert", "99_Herrieden/Küche");
    await expectUploaded("immoexpert", "99_Herrieden/Küche");
  });

  it("ferdinand: Hausordner verweigert", async () => {
    await expectRefused("ferdinand", "99_Herrieden/Belege/2027");
    await expectRefused("ferdinand", "99_Forth");
    await expectRefused("ferdinand", "99_wolfratshausen/x");
    await expectRefused("ferdinand", "Belege/../99_Herrieden/Belege");
  });

  it("ferdinand: eigener Belegordner und Nachbarpräfix erlaubt (Gegenprobe)", async () => {
    await expectUploaded("ferdinand", `${FIRMA_BELEGE}/2027_01`);
    await expectUploaded("ferdinand", "99_Herrieden2/x");
  });

  it("Verweigerung gilt auch für die Vorschau (confirm=false) und lässt die Quelle liegen", async () => {
    const r = await upload("immoexpert", `${FIRMA_BELEGE}/2027_01`, { confirm: false });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/drive path scope/u);
    const r2 = await upload("immoexpert", `${FIRMA_BELEGE}/2027_01`, { keep_source: false });
    expect(r2.isError).toBe(true);
    await expect(readFile(join(root, "immoexpert", "beleg.pdf"))).resolves.toBeDefined();
  });

  it("target_file_name wird mitgeprüft (Pfad = Ordner + Zielname)", async () => {
    await expectRefused("ferdinand", "/", { target_file_name: "99_Forth" });
  });

  it("ohne die neuen Felder wie bisher: jeder Ordner erlaubt", async () => {
    await expectUploaded("alt", "99_Forth/Belege");
    await expectUploaded("alt", `${FIRMA_BELEGE}/2027_01`);
  });

  it("Operator (Legacy-Token) ist nicht pfadgesperrt, wie in ms-mcp", async () => {
    const r = await runWithIdentity({ personaKey: "__operator__", sub: "__operator__" }, () =>
      handleUploadLocalFile(
        {
          file_name: "beleg.pdf",
          folder_path: "99_Forth",
          confirm: true,
          keep_source: true,
          target_persona_key: "immoexpert",
        },
        deps(),
      ),
    );
    expect(r.isError).toBeUndefined();
    expect(uploadLocalFileToDrive).toHaveBeenCalledTimes(1);
  });
});
