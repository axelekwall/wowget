import { zipSync } from "fflate";
import { describe, expect, test } from "vite-plus/test";
import { CachedHttp } from "../src/http.ts";
import { normaliseName } from "../src/registry.ts";
import { extractAddons, folderSupportsFlavor } from "../src/registry-check/addons.ts";
import {
  checkEntry,
  disabledReason,
  parseRegistryText,
  rewriteEntry,
  unchangedEntries,
} from "../src/registry-check/check.ts";
import { downloadZip, md5Hex } from "../src/registry-check/download.ts";
import { fakeFetch, json } from "./helpers/fetch.ts";

const text = (s: string) => new TextEncoder().encode(s);

const QUESTIE = `
[[addon]]
name = "Questie"
source = "github:Questie/Questie"
flavors = ["classic", "forever"]
folders = ["Questie"]
`;

describe("parseRegistryText", () => {
  test("reads an entry and defaults aliases to empty", () => {
    expect(parseRegistryText(QUESTIE, { strict: true })).toEqual({
      entries: [
        {
          name: "Questie",
          source: "github:Questie/Questie",
          flavors: ["classic", "forever"],
          folders: ["Questie"],
          aliases: [],
        },
      ],
      problems: [],
    });
  });

  test("strict mode reports unknown keys and invalid entries; lenient mode drops them", () => {
    const registry = `${QUESTIE}
category = "quests"

[[addon]]
name = "Direct"
source = "url:https://example.com/Direct.zip"
flavors = ["classic"]
folders = ["Direct"]

[[addon]]
name = "NoFlavors"
source = "wowi:1"
flavors = ["vanilla"]
folders = []
`;
    const strict = parseRegistryText(registry, { strict: true });
    expect(strict.problems).toEqual([
      'addon #1 (Questie): unknown key "category"',
      "addon #2 (Direct): url: sources are not allowed in the registry",
      'addon #3 (NoFlavors): flavor "vanilla" is not one of forever, mainline, classic, bcc, wrath, cata, mists',
      "addon #3 (NoFlavors): folders must be a non-empty array of folder names",
    ]);
    expect(strict.entries).toEqual([]);
    expect(parseRegistryText(registry).entries.map((e) => e.name)).toEqual(["Questie"]);
  });

  test("names and aliases share one namespace after normalisation", () => {
    const registry = `
[[addon]]
name = "Raider.IO"
source = "github:RaiderIO/raiderio-addon"
flavors = ["mainline"]
folders = ["RaiderIO"]

[[addon]]
name = "Other"
aliases = ["raider io"]
source = "wowi:2"
flavors = ["mainline"]
folders = ["Other"]
`;
    const { entries, problems } = parseRegistryText(registry, { strict: true });
    expect(problems).toEqual(['addon #2 (Other): "raiderio" is already used by Raider.IO']);
    expect(entries.map((e) => e.name)).toEqual(["Raider.IO"]);
    expect(normaliseName("Prat-3.0")).toBe("prat30");
  });

  test("reads a disabled reason and rejects an empty one", () => {
    const disabled = QUESTIE.replace('folders = ["Questie"]', 'folders = ["Questie"]\ndisabled = "gone"');
    expect(parseRegistryText(disabled, { strict: true }).entries[0]!.disabled).toBe("gone");
    const empty = QUESTIE.replace('folders = ["Questie"]', 'folders = ["Questie"]\ndisabled = ""');
    expect(parseRegistryText(empty, { strict: true }).problems).toEqual([
      "addon #1 (Questie): disabled must be a non-empty one-line string",
    ]);
  });

  test("invalid TOML is a source error", () => {
    expect(() => parseRegistryText("[[addon]\n")).toThrow("not valid TOML");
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

describe("unchangedEntries", () => {
  test("an entry is unchanged when the base has the same check inputs under its name", () => {
    const base = `${QUESTIE}
[[addon]]
name = "Foo"
source = "wowi:42"
flavors = ["classic"]
folders = ["Foo"]
`;
    const head = `${QUESTIE.replace('flavors = ["classic", "forever"]', 'flavors = ["forever", "classic"]')}
aliases = ["quest helper"]

[[addon]]
name = "Foo"
source = "wowi:42"
flavors = ["classic", "mainline"]
folders = ["Foo"]

[[addon]]
name = "New"
source = "wowi:43"
flavors = ["classic"]
folders = ["New"]
`;
    // Questie only reordered flavors and gained an alias; Foo changed flavors; New is new.
    expect(unchangedEntries(parseRegistryText(head, { strict: true }).entries, base)).toEqual(new Set(["Questie"]));
  });
});

describe("rewriteEntry", () => {
  const registry = `# header
[[addon]]
name = "A"
source = "wowi:1"
flavors = ["classic"]
folders = ["A"]

# B keeps its comment
[[addon]]
name = "B"
aliases = ["bee"]
source = "wowi:2"
flavors = ["classic"] # was retail too
folders = ["B"]
`;

  test("replaces only the named entry's flavors and folders", () => {
    const out = rewriteEntry(registry, "B", { flavors: ["forever", "classic"], folders: ["B", "B_Options"] });
    expect(out).toBe(
      registry
        .replace('flavors = ["classic"] # was retail too', 'flavors = ["forever", "classic"]')
        .replace('folders = ["B"]', 'folders = ["B", "B_Options"]'),
    );
    expect(parseRegistryText(out, { strict: true }).problems).toEqual([]);
  });

  test("sets, replaces and removes the disabled line", () => {
    const off = rewriteEntry(registry, "A", { disabled: "installs on no flavor" });
    expect(off).toBe(registry.replace('folders = ["A"]', 'folders = ["A"]\ndisabled = "installs on no flavor"'));
    expect(parseRegistryText(off, { strict: true }).entries[0]!.disabled).toBe("installs on no flavor");
    const again = rewriteEntry(off, "A", { disabled: "still nothing" });
    expect(again).toBe(registry.replace('folders = ["A"]', 'folders = ["A"]\ndisabled = "still nothing"'));
    expect(rewriteEntry(again, "A", { flavors: ["classic", "bcc"], folders: ["A"], disabled: null })).toBe(
      registry.replace('flavors = ["classic"]\nfolders = ["A"]', 'flavors = ["classic", "bcc"]\nfolders = ["A"]'),
    );
  });

  test("refuses unknown names and multi-line arrays", () => {
    expect(() => rewriteEntry(registry, "C", { flavors: ["classic"], folders: ["C"] })).toThrow("no [[addon]]");
    const multi = registry.replace('folders = ["A"]', 'folders = [\n  "A",\n]');
    expect(() => rewriteEntry(multi, "A", { flavors: ["classic"], folders: ["A"] })).toThrow("not a one-line array");
  });
});
