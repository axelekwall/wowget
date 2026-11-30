import { zipSync } from "fflate";
import { describe, expect, test } from "vite-plus/test";
import { CachedHttp, type FetchFn } from "../src/http.ts";
import { normaliseName, parseRegistry } from "../src/registry.ts";
import { extractAddons, folderSupportsFlavor, ZIP_LIMITS } from "../src/registry-check/addons.ts";
import { checkEntry, disabledReason } from "../src/registry-check/check.ts";
import { DOWNLOAD_LIMITS, downloadZip, md5Hex } from "../src/registry-check/download.ts";
import { fakeFetch, json } from "./helpers/fetch.ts";

const text = (s: string) => new TextEncoder().encode(s);

const QUESTIE = {
  name: "Questie",
  source: "github:Questie/Questie",
  flavors: ["classic", "forever"],
  folders: ["Questie"],
};

describe("parseRegistry", () => {
  test("reads an entry and defaults aliases to empty", () => {
    expect(parseRegistry({ addon: [QUESTIE] }, { strict: true })).toEqual({
      entries: [{ ...QUESTIE, aliases: [] }],
      problems: [],
    });
  });

  test("strict mode reports unknown keys and invalid entries; lenient mode drops them", () => {
    const registry = {
      addon: [
        { ...QUESTIE, category: "quests" },
        { name: "Direct", source: "url:https://example.com/Direct.zip", flavors: ["classic"], folders: ["Direct"] },
        { name: "NoFlavors", source: "wowi:1", flavors: ["vanilla"], folders: [] },
      ],
    };
    const strict = parseRegistry(registry, { strict: true });
    expect(strict.problems).toEqual([
      'addon #1 (Questie): unknown key "category"',
      "addon #2 (Direct): url: sources are not allowed in the registry",
      'addon #3 (NoFlavors): flavor "vanilla" is not one of forever, mainline, classic, bcc, wrath, cata, mists',
      "addon #3 (NoFlavors): folders must be a non-empty array of folder names",
    ]);
    expect(strict.entries).toEqual([]);
    expect(parseRegistry(registry).entries.map((e) => e.name)).toEqual(["Questie"]);
  });

  test("names and aliases share one namespace after normalisation", () => {
    const { entries, problems } = parseRegistry(
      {
        addon: [
          { name: "Raider.IO", source: "github:RaiderIO/raiderio-addon", flavors: ["mainline"], folders: ["RaiderIO"] },
          { name: "Other", aliases: ["raider io"], source: "wowi:2", flavors: ["mainline"], folders: ["Other"] },
        ],
      },
      { strict: true },
    );
    expect(problems).toEqual(['addon #2 (Other): "raiderio" is already used by Raider.IO']);
    expect(entries.map((e) => e.name)).toEqual(["Raider.IO"]);
    expect(normaliseName("Prat-3.0")).toBe("prat30");
  });

  test("reads a disabled reason and rejects an empty one", () => {
    expect(parseRegistry({ addon: [{ ...QUESTIE, disabled: "gone" }] }, { strict: true }).entries[0]!.disabled).toBe(
      "gone",
    );
    expect(parseRegistry({ addon: [{ ...QUESTIE, disabled: "" }] }, { strict: true }).problems).toEqual([
      "addon #1 (Questie): disabled must be a non-empty one-line string",
    ]);
  });
});

describe("extractAddons", () => {
  test("finds addon folders at the top level and ignores other directories", () => {
    const folders = extractAddons(
      zipSync({
        "Foo/Foo.toc": text("## Interface: 11507\n"),
        "Foo/Foo.lua": text("-- foo\n"),
        "Foo_Options/Foo_Options-Classic.toc": text("## Interface: 11507\n"),
        "Docs/readme.txt": text("hi"),
        "__MACOSX/Foo/._Foo.toc": text(""),
      }),
    );
    expect(folders.map((f) => f.name)).toEqual(["Foo", "Foo_Options"]);
    expect([...folders[0]!.files.keys()].sort()).toEqual(["Foo.lua", "Foo.toc"]);
  });

  test("looks one level down under a single directory that is not an addon", () => {
    const folders = extractAddons(
      zipSync({
        "release-1.0/Foo/Foo.toc": text("## Interface: 11507\n"),
        "release-1.0/Bar/Bar_Mainline.toc": text("## Interface: 110100\n"),
      }),
    );
    expect(folders.map((f) => f.name)).toEqual(["Bar", "Foo"]);
  });

  test("rejects zips without addon folders, unsafe paths and corrupt bytes", () => {
    expect(() => extractAddons(zipSync({ "Foo/readme.txt": text("hi") }))).toThrow("no addon folder");
    expect(() => extractAddons(zipSync({ "Foo/Foo.toc": text(""), "../evil.lua": text("") }))).toThrow(
      "escapes the target directory",
    );
    expect(() => extractAddons(zipSync({ "/abs/Foo.toc": text("") }))).toThrow("absolute path");
    expect(() => extractAddons(text("not a zip"))).toThrow(expect.objectContaining({ code: "zip" }));
  });
});

/** Rewrites the uncompressed size the central directory of `zip` declares for `name`. */
function setDeclaredSize(zip: Uint8Array, name: string, size: number): Uint8Array {
  const out = zip.slice();
  const view = new DataView(out.buffer);
  for (let i = 0; i + 46 <= out.length; i++) {
    if (view.getUint32(i, true) !== 0x02014b50) continue;
    const nameLength = view.getUint16(i + 28, true);
    if (new TextDecoder().decode(out.subarray(i + 46, i + 46 + nameLength)) !== name) continue;
    view.setUint32(i + 24, size, true);
    return out;
  }
  throw new Error(`no central directory entry ${name}`);
}

describe("zip limits", () => {
  const big = zipSync({ "Foo/Foo.toc": text("## Interface: 11507\n"), "Foo/big.lua": new Uint8Array(5000) });

  test("refuse a small zip that unpacks past the limit and one with too many entries", () => {
    expect(big.length).toBeLessThan(1000);
    expect(() => extractAddons(big, { ...ZIP_LIMITS, maxUnpackedBytes: 1024 })).toThrow(
      expect.objectContaining({
        code: "zip",
        message: expect.stringContaining("unpacks to more than the limit of 1 KiB"),
      }),
    );
    expect(() => extractAddons(big, { ...ZIP_LIMITS, maxEntries: 1 })).toThrow(
      expect.objectContaining({ code: "zip", message: expect.stringContaining("more than the limit of 1 entries") }),
    );
    expect(() => extractAddons(big, { ...ZIP_LIMITS, maxTocBytes: 4 })).toThrow(
      expect.objectContaining({ code: "zip", message: expect.stringContaining(".toc files") }),
    );
  });

  test("inflate only .toc files, and stop an entry that unpacks past its declared size", () => {
    const [folder] = extractAddons(big);
    expect(folder!.files.get("big.lua")).toBeUndefined();
    expect(new TextDecoder().decode(folder!.files.get("Foo.toc"))).toBe("## Interface: 11507\n");
    expect(() => extractAddons(setDeclaredSize(big, "Foo/Foo.toc", 5))).toThrow(
      expect.objectContaining({
        code: "zip",
        message: expect.stringContaining("Foo/Foo.toc unpacks to more than the 5 bytes"),
      }),
    );
  });

  test("read the entry count and offset from a zip64 end record", () => {
    const plain = zipSync({ "Foo/Foo.toc": text("## Interface: 11507\n") });
    const eocd = plain.length - 22;
    const view = new DataView(plain.buffer);
    const record = new DataView(new ArrayBuffer(56));
    record.setUint32(0, 0x06064b50, true);
    record.setBigUint64(32, BigInt(view.getUint16(eocd + 10, true)), true);
    record.setBigUint64(48, BigInt(view.getUint32(eocd + 16, true)), true);
    const locator = new DataView(new ArrayBuffer(20));
    locator.setUint32(0, 0x07064b50, true);
    locator.setBigUint64(8, BigInt(eocd), true);
    const end = plain.slice(eocd);
    const endView = new DataView(end.buffer);
    endView.setUint16(10, 0xffff, true);
    endView.setUint32(16, 0xffffffff, true);
    const zip64 = new Uint8Array([
      ...plain.subarray(0, eocd),
      ...new Uint8Array(record.buffer),
      ...new Uint8Array(locator.buffer),
      ...end,
    ]);
    expect(extractAddons(zip64).map((f) => f.name)).toEqual(["Foo"]);
  });

  test("read stored entries", () => {
    const stored = zipSync({ "Foo/Foo.toc": [text("## Interface: 11507\n"), { level: 0 }] });
    expect(new TextDecoder().decode(extractAddons(stored)[0]!.files.get("Foo.toc"))).toBe("## Interface: 11507\n");
  });
});

describe("folderSupportsFlavor", () => {
  const folder = (files: Record<string, string>) => ({
    name: "Foo",
    files: new Map(Object.entries(files).map(([k, v]) => [k, text(v)])),
  });

  test("an own-suffix TOC means yes; interface lists decide the rest", () => {
    expect(folderSupportsFlavor(folder({ "Foo_Vanilla.toc": "" }), "classic")).toBe("yes");
    expect(folderSupportsFlavor(folder({ "Foo.toc": "## Interface: 11507, 110100\n" }), "mainline")).toBe("yes");
    expect(folderSupportsFlavor(folder({ "Foo.toc": "## Interface: 11507\n" }), "mainline")).toBe("no");
    expect(folderSupportsFlavor(folder({ "Foo.toc": "## Title: Foo\n" }), "mainline")).toBe("unknown");
    expect(folderSupportsFlavor(folder({ "Foo-Classic.toc": "## Interface: 50500\n" }), "mists")).toBe("yes");
    expect(folderSupportsFlavor(folder({ "Foo.toc": "## Interface: 11507\n## Interface-Cata: 40402\n" }), "cata")).toBe(
      "yes",
    );
    expect(folderSupportsFlavor(folder({ "Other.toc": "## Interface: 11507\n" }), "classic")).toBe("unknown");
  });
});

describe("downloadZip", () => {
  const zip = zipSync({ "Foo/Foo.toc": text("## Interface: 11507\n") });
  const resolved = {
    source: "wowi:42",
    releaseId: "1.0",
    version: "1.0",
    filename: "Foo-1.0.zip",
    downloadUrl: "https://dl/42",
    flavorVerified: false,
  };

  test("returns the bytes when the listed checksums match", async () => {
    const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", zip))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const { fetch } = fakeFetch({ "https://dl/42": () => new Response(zip) });
    const bytes = await downloadZip({ ...resolved, sha256, md5: (await md5Hex(zip)).toUpperCase() }, fetch);
    expect(bytes).toEqual(zip);
  });

  test("rejects a checksum mismatch, a web page and a failed download as network errors", async () => {
    const { fetch } = fakeFetch({
      "https://dl/42": () => new Response(zip),
      "https://dl/page": () => new Response("<!DOCTYPE html><html><body>awaiting approval</body></html>"),
    });
    await expect(downloadZip({ ...resolved, md5: "0".repeat(32) }, fetch)).rejects.toMatchObject({
      code: "network",
      message: expect.stringContaining("Checksum mismatch"),
    });
    await expect(downloadZip({ ...resolved, sha256: "0".repeat(64) }, fetch)).rejects.toMatchObject({
      code: "network",
      message: expect.stringContaining("Checksum mismatch"),
    });
    await expect(downloadZip({ ...resolved, downloadUrl: "https://dl/page" }, fetch)).rejects.toMatchObject({
      code: "network",
      message: expect.stringContaining("awaiting approval"),
    });
    await expect(downloadZip({ ...resolved, downloadUrl: "https://dl/missing" }, fetch)).rejects.toMatchObject({
      code: "network",
      message: expect.stringContaining("HTTP 404"),
    });
  });

  test("stops reading a body over the cap, with or without a Content-Length", async () => {
    let cancelled = false;
    const endless = () =>
      new Response(
        new ReadableStream({
          pull: (controller) => controller.enqueue(new Uint8Array(1024)),
          cancel: () => {
            cancelled = true;
          },
        }),
      );
    const limits = { ...DOWNLOAD_LIMITS, maxArchiveBytes: 4096 };
    const { fetch } = fakeFetch({
      "https://dl/endless": endless,
      "https://dl/declared": () => new Response(zip, { headers: { "content-length": "5000" } }),
    });
    await expect(downloadZip({ ...resolved, downloadUrl: "https://dl/endless" }, fetch, limits)).rejects.toMatchObject({
      code: "network",
      message: expect.stringContaining("larger than the limit of 4 KiB"),
    });
    expect(cancelled).toBe(true);
    await expect(downloadZip({ ...resolved, downloadUrl: "https://dl/declared" }, fetch, limits)).rejects.toMatchObject(
      {
        code: "network",
        message: expect.stringContaining("larger than the limit"),
      },
    );
  });

  test("gives up on a download past its deadline", async () => {
    const hanging: FetchFn = (_input, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    await expect(downloadZip(resolved, hanging, { ...DOWNLOAD_LIMITS, timeoutMs: 20 })).rejects.toMatchObject({
      code: "network",
      message: expect.stringContaining("Download of https://dl/42 failed"),
    });
  });

  test("rejects a zip with an unreadable entry that is not a TOC", async () => {
    const corrupt = zipSync({ "Foo/Foo.toc": text("## Interface: 11507\n"), "Foo/core.lua": new Uint8Array(5000) });
    // The first occurrence of the name is in the local header; fflate writes no extra field there.
    const name = text("Foo/core.lua");
    const at = corrupt.findIndex((_, i) => name.every((b, j) => corrupt[i + j] === b));
    // Block type 3 is invalid in deflate.
    corrupt.fill(0xff, at + name.length, at + name.length + 4);
    expect(extractAddons(corrupt).map((f) => f.name)).toEqual(["Foo"]);
    const { fetch } = fakeFetch({ "https://dl/42": () => new Response(corrupt) });
    await expect(downloadZip(resolved, fetch)).rejects.toMatchObject({
      code: "zip",
      message: expect.stringContaining("Foo/core.lua"),
    });
  });

  test("md5Hex matches the RFC 1321 test vector", async () => {
    expect(await md5Hex(text("abc"))).toBe("900150983cd24fb0d6963f7d28e17f72");
  });
});

describe("checkEntry", () => {
  const API = "https://api.mmoui.com/v3/game/WOW/filedetails/42.json";
  const DL = "https://cdn.wowinterface.com/downloads/getfile.php?id=42";
  const zip = zipSync({
    "Foo/Foo.toc": text("## Interface: 11507\n## Title: Foo\n"),
    "Foo/Foo.lua": text("-- foo\n"),
  });

  function deps(routes?: Parameters<typeof fakeFetch>[0]) {
    const fake = fakeFetch(
      routes ?? {
        [API]: () => json([{ UID: 42, UIName: "Foo", UIFileName: "Foo-1.0.zip", UIVersion: "1.0", UIDownload: DL }]),
        [DL]: () => new Response(zip),
      },
    );
    return {
      http: new CachedHttp({ fetch: fake.fetch, maxAgeMs: Infinity }),
      fetch: fake.fetch,
      requests: fake.requests,
    };
  }

  test("passes when the listed flavors and folders match what installs, downloading the zip once", async () => {
    const d = deps();
    const report = await checkEntry(
      { name: "Foo", source: "wowi:42", flavors: ["classic"], folders: ["Foo"], aliases: [] },
      d,
    );
    expect(report.supported).toEqual(["classic"]);
    expect(report.folders).toEqual(["Foo"]);
    expect(report.mismatches).toEqual([]);
    expect(report.defaultName).toBe("Foo");
    expect(d.requests.filter((r) => r.url === DL)).toHaveLength(1);
  });

  test("reports listed flavors that do not install and folders that differ", async () => {
    const report = await checkEntry(
      {
        name: "Foo",
        source: "wowi:42",
        flavors: ["classic", "mainline"],
        folders: ["Foo", "Foo_Options"],
        aliases: [],
      },
      deps(),
    );
    expect(report.mismatches).toEqual([
      'lists mainline, which does not install: Foo: TOC support is "no"',
      'lists folders ["Foo","Foo_Options"], installs ["Foo"]',
    ]);
  });

  test("a disabled entry matches while it installs nowhere and mismatches once it installs", async () => {
    const installs = await checkEntry(
      { name: "Foo", source: "wowi:42", flavors: ["mainline"], folders: ["Old"], aliases: [], disabled: "gone" },
      deps(),
    );
    expect(installs.mismatches).toEqual(["is disabled, but installs on classic"]);

    const nowhere = await checkEntry(
      { name: "Foo", source: "wowi:42", flavors: ["classic"], folders: ["Foo"], aliases: [], disabled: "gone" },
      deps({ [API]: () => new Response("not found", { status: 404 }) }),
    );
    expect(nowhere.supported).toEqual([]);
    expect(nowhere.mismatches).toEqual([]);
    expect(disabledReason(nowhere, "2026-11-05")).toMatch(/^installs on no flavor \(checked 2026-11-05\): /);
  });

  test("a zip without addon folders is a per-flavor reason, not an error", async () => {
    const report = await checkEntry(
      { name: "Foo", source: "wowi:42", flavors: ["classic"], folders: ["Foo"], aliases: [] },
      deps({
        [API]: () => json([{ UID: 42, UIName: "Foo", UIFileName: "Foo-1.0.zip", UIVersion: "1.0", UIDownload: DL }]),
        [DL]: () => new Response(zipSync({ "readme.txt": text("hi") })),
      }),
    );
    expect(report.supported).toEqual([]);
    expect(report.results[0]!.reason).toContain("no addon folder");
  });
});
