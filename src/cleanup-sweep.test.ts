import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sweepExpiredUploads } from "./cleanup-sweep.js";

describe("sweepExpiredUploads", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "drive-relay-sweep-"));
    await mkdir(join(root, "ferdinand"), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("deletes only files older than the TTL", async () => {
    const oldFile = join(root, "ferdinand", "old.pdf");
    const freshFile = join(root, "ferdinand", "fresh.pdf");
    await writeFile(oldFile, "old");
    await writeFile(freshFile, "fresh");

    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(oldFile, oldTime, oldTime);

    const deleted = await sweepExpiredUploads(root, 24);
    expect(deleted).toBe(1);

    await expect(writeFile(oldFile, "x", { flag: "wx" })).resolves.toBeUndefined(); // recreated fine, proves it was gone
    const freshContent = await import("node:fs/promises").then((fs) =>
      fs.readFile(freshFile, "utf8"),
    );
    expect(freshContent).toBe("fresh");
  });

  it("never touches a nested subdirectory", async () => {
    const nestedDir = join(root, "ferdinand", "nested");
    await mkdir(nestedDir);
    const nestedFile = join(nestedDir, "old.pdf");
    await writeFile(nestedFile, "x");
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(nestedFile, oldTime, oldTime);

    await sweepExpiredUploads(root, 24);

    const content = await import("node:fs/promises").then((fs) => fs.readFile(nestedFile, "utf8"));
    expect(content).toBe("x");
  });

  it("returns 0 and does not throw when the root does not exist", async () => {
    const deleted = await sweepExpiredUploads(join(root, "does-not-exist"), 24);
    expect(deleted).toBe(0);
  });
});
