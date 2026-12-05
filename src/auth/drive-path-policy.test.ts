import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { DrivePolicy, parseDrivePath, parsePrefix } from "./drive-path-policy.js";
import {
  isUploadPathAllowed,
  loadPersonaScopesFromFile,
  resetLoadedPersonaScopes,
  setLoadedPersonaScopes,
} from "./persona-scopes.js";

const HAEUSER = ["99_Forth", "99_Herrieden", "99_Wolfratshausen", "99_Immobilien_alle"];
const FIRMA = "/02. PommerITConsultingGmbH/03. Dokumente/Belege/2027_01";

const v = (path: string, wire = false) => {
  const r = parseDrivePath(path, wire);
  if (r === null) throw new Error(`rejected: ${path}`);
  return r;
};

describe("parseDrivePath — Normalisierung", () => {
  it("führende/abschließende Slashes egal", () => {
    expect(v("/99_Forth/Belege/")).toEqual([["99_forth", "belege"]]);
    expect(v("//99_Forth/Belege//")).toEqual(v("99_Forth/Belege"));
  });

  it("Groß/klein egal, NFC == NFD", () => {
    expect(v("99_HERRIEDEN/Küche")).toEqual(v("99_herrieden/Küche"));
  });

  it("nachgestellte Punkte/Leerzeichen zählen nicht", () => {
    expect(v("99_Forth ./x")).toEqual(v("99_Forth/x"));
  });

  it.each([
    "99_Forth/../x",
    "99_Forth/./x",
    "99_Forth/.../x",
    "99_Forth/.. /x",
    "99_Forth\\x",
    "99_Forth//x",
    "99_Forth/a:b",
    "99_Forth/\u0000x",
  ])("logisch abgewiesen: %j", (p) => {
    expect(parseDrivePath(p, false)).toBeNull();
  });

  it.each([
    "99_Forth/%2e%2e/x",
    "99_Forth/%2E%2E/x",
    "99_Forth/%252e%252e/x",
    "99_Forth/%5cx",
    "99_Forth/x%3Ay",
    "99_Forth/..%2fx",
    "a%25252525252e",
  ])("Wire-Kodierung abgewiesen: %j", (p) => {
    expect(parseDrivePath(p, true)).toBeNull();
  });

  it("Wire: %20/Umlaut dekodiert, einsames % bleibt", () => {
    expect(v("99_Forth/Umsatz%20100%25/x", true)).toEqual([["99_forth", "umsatz 100%", "x"]]);
    expect(v("99_Forth/Umsatz 100%", true)).toEqual([["99_forth", "umsatz 100%"]]);
    expect(v("99_Herrieden/K%C3%BCche", true)).toEqual(v("99_Herrieden/Küche"));
  });
});

describe("parsePrefix", () => {
  it.each(["", "/", "..", "a/../b", "a\\b"])("ungültig: %j", (bad) => {
    expect(() => parsePrefix(bad)).toThrow();
  });
});

describe("DrivePolicy.driveAllow", () => {
  const p = new DrivePolicy({ driveAllow: HAEUSER });
  it("nur an der Segmentgrenze", () => {
    expect(p.canAccessItem(v("99_Forth/Belege/2027/x.pdf"))).toBe(true);
    expect(p.canAccessItem(v("99_Forth2/x"))).toBe(false);
    expect(p.canAccessItem(v("99_Fort"))).toBe(false);
    expect(p.canAccessItem(v("x/99_Forth"))).toBe(false);
    expect(p.canAccessItem(v(FIRMA))).toBe(false);
    expect(p.canAccessItem([[]])).toBe(false);
  });
  it("jede Lesart muss passen", () => {
    expect(p.canAccessItem(v("99_Forth%252fx", true))).toBe(false);
    expect(p.canAccessItem(v("99_Forth%2fx", true))).toBe(true);
  });
  it("leere Liste erlaubt nichts", () => {
    expect(new DrivePolicy({ driveAllow: [] }).canAccessItem(v("99_Forth"))).toBe(false);
  });
});

describe("DrivePolicy.driveDeny", () => {
  const p = new DrivePolicy({ driveDeny: HAEUSER });
  it("Hausordner verboten, Rest und Nachbarpräfix erlaubt", () => {
    expect(p.canAccessItem(v("99_herrieden/Belege/2027"))).toBe(false);
    expect(p.canAccessItem(v("99_Herrieden2/x"))).toBe(true);
    expect(p.canAccessItem(v(FIRMA))).toBe(true);
  });
  it("restricts", () => {
    expect(new DrivePolicy({}).restricts).toBe(false);
    expect(new DrivePolicy({ driveDeny: [] }).restricts).toBe(false);
    expect(new DrivePolicy({ driveAllow: [] }).restricts).toBe(true);
  });
});

describe("persona-scopes: Felder laden und isUploadPathAllowed", () => {
  beforeEach(() => resetLoadedPersonaScopes());
  const write = (obj: unknown) => {
    const f = join(mkdtempSync(join(tmpdir(), "scopes-")), "s.json");
    writeFileSync(f, JSON.stringify(obj));
    return f;
  };

  it("lädt driveAllow/driveDeny; ohne Felder alles erlaubt (wie bisher)", () => {
    loadPersonaScopesFromFile(
      write({
        immoexpert: { uploads: true, driveAllow: HAEUSER },
        ferdinand: { uploads: true, driveDeny: HAEUSER },
        alt: { uploads: true },
      }),
    );
    expect(isUploadPathAllowed("alt", "/irgendwo/x.pdf")).toBe(true);
    expect(isUploadPathAllowed("alt", "/99_Forth/x.pdf")).toBe(true);
    expect(isUploadPathAllowed("immoexpert", "/99_Forth/x.pdf")).toBe(true);
    expect(isUploadPathAllowed("immoexpert", "/irgendwo/x.pdf")).toBe(false);
  });

  it("ungültiges Präfix / falscher Typ → Ladefehler", () => {
    expect(() =>
      loadPersonaScopesFromFile(write({ x: { uploads: true, driveAllow: ["a/../b"] } })),
    ).toThrow(/invalid driveAllow prefix/u);
    expect(() =>
      loadPersonaScopesFromFile(write({ x: { uploads: true, driveDeny: [""] } })),
    ).toThrow(/invalid driveDeny prefix/u);
    expect(() =>
      loadPersonaScopesFromFile(write({ x: { uploads: true, driveAllow: "99_Forth" } })),
    ).toThrow(/invalid shape/u);
  });

  it("fail-closed: unbekannt, null, nichts geladen, kaputtes Präfix an der Tabelle vorbei", () => {
    expect(isUploadPathAllowed("immoexpert", "/99_Forth/x")).toBe(false); // nothing loaded
    setLoadedPersonaScopes({
      kaputt: { uploads: true, driveAllow: ["a/../b"] },
      ok: { uploads: true },
    });
    expect(isUploadPathAllowed(null, "/x")).toBe(false);
    expect(isUploadPathAllowed("unbekannt", "/x")).toBe(false);
    expect(isUploadPathAllowed("kaputt", "/a/b/x")).toBe(false);
    expect(isUploadPathAllowed("ok", "/x")).toBe(true);
  });
});
