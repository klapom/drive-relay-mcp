import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chunkedUpload,
  resolveDrivePath,
  simpleUpload,
  uploadLocalFileToDrive,
} from "./graph-upload.js";

const GRAPH = "https://graph.microsoft.com/v1.0";

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

describe("resolveDrivePath", () => {
  it("defaults to /me/drive when no userId given", () => {
    expect(resolveDrivePath()).toBe("/me/drive");
  });

  it("treats literal 'me' as no userId", () => {
    expect(resolveDrivePath("me")).toBe("/me/drive");
  });

  it("builds /users/{id}/drive for a real userId", () => {
    expect(resolveDrivePath("klaus.pommer@pommerconsulting.de")).toBe(
      "/users/klaus.pommer%40pommerconsulting.de/drive",
    );
  });
});

describe("simpleUpload", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("PUTs content and returns the driveItem at or below 4MB", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ id: "abc", name: "x.pdf", size: 10, webUrl: "https://x" }),
    );
    const item = await simpleUpload(GRAPH, "/me/drive", "/x.pdf", Buffer.from("hello"), "tok");
    expect(item.id).toBe("abc");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("root:/x.pdf:/content");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("throws with response body on a non-ok status", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "nope" }, false, 403));
    await expect(
      simpleUpload(GRAPH, "/me/drive", "/x.pdf", Buffer.from("hello"), "tok"),
    ).rejects.toThrow(/403/);
  });
});

describe("chunkedUpload", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("creates a session then uploads chunks, returning the final driveItem", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ uploadUrl: "https://upload", expirationDateTime: "later" }),
      )
      .mockResolvedValueOnce(jsonResponse({ nextExpectedRanges: ["5-9"] }))
      .mockResolvedValueOnce(
        jsonResponse({ id: "big", name: "big.pdf", size: 10, webUrl: "https://big" }),
      );

    const data = Buffer.from("0123456789");
    const item = await chunkedUpload(
      GRAPH,
      "/me/drive",
      "/big.pdf",
      async (offset, length) => data.subarray(offset, offset + length),
      10,
      "replace",
      "tok",
      5,
    );
    expect(item.id).toBe("big");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries a failed chunk up to 3 attempts then succeeds", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ uploadUrl: "https://upload", expirationDateTime: "later" }),
      )
      .mockRejectedValueOnce(new Error("network blip"))
      .mockResolvedValueOnce(
        jsonResponse({ id: "ok", name: "ok.pdf", size: 3, webUrl: "https://ok" }),
      );

    const data = Buffer.from("abc");
    const item = await chunkedUpload(
      GRAPH,
      "/me/drive",
      "/ok.pdf",
      async () => data,
      3,
      "replace",
      "tok",
      3,
    );
    expect(item.id).toBe("ok");
  }, 10000);
});

describe("uploadLocalFileToDrive", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("routes small files through simpleUpload", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ id: "s", name: "s.pdf", size: 3, webUrl: "https://s" }),
    );
    const item = await uploadLocalFileToDrive({
      graphBaseUrl: GRAPH,
      drivePath: "/me/drive",
      folderPath: "/Belege",
      targetFileName: "s.pdf",
      totalSize: 3,
      readAll: async () => Buffer.from("abc"),
      readChunk: async () => Buffer.alloc(0),
      conflictBehavior: "replace",
      accessToken: "tok",
    });
    expect(item.id).toBe("s");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("routes large files through chunkedUpload", async () => {
    const bigSize = 5 * 1024 * 1024; // > 4MB
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ uploadUrl: "https://upload", expirationDateTime: "later" }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ id: "big", name: "big.pdf", size: bigSize, webUrl: "https://big" }),
      );

    const item = await uploadLocalFileToDrive({
      graphBaseUrl: GRAPH,
      drivePath: "/me/drive",
      folderPath: "/Belege",
      targetFileName: "big.pdf",
      totalSize: bigSize,
      readAll: async () => Buffer.alloc(bigSize),
      readChunk: async (_offset, length) => Buffer.alloc(length),
      conflictBehavior: "replace",
      accessToken: "tok",
    });
    expect(item.id).toBe("big");
  });

  it("rejects an unsafe target file name before any network call", async () => {
    await expect(
      uploadLocalFileToDrive({
        graphBaseUrl: GRAPH,
        drivePath: "/me/drive",
        folderPath: "/Belege",
        targetFileName: "../evil.pdf",
        totalSize: 3,
        readAll: async () => Buffer.from("abc"),
        readChunk: async () => Buffer.alloc(0),
        conflictBehavior: "replace",
        accessToken: "tok",
      }),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
