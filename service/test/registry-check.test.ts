import { Zip, ZipDeflate, ZipPassThrough, zipSync } from "fflate"
import { describe, expect, test } from "vite-plus/test"

import { CachedHttp, type FetchFn } from "../src/http.ts"
import {
  extractAddons,
  folderSupportsFlavor,
  ZIP_LIMITS,
  ZipReader,
} from "../src/registry-check/addons.ts"
import { checkEntry, disabledReason } from "../src/registry-check/check.ts"
import { DOWNLOAD_LIMITS, downloadZip } from "../src/registry-check/download.ts"
import { normaliseName, parseRegistry } from "../src/registry.ts"
import { fakeFetch, json } from "./helpers/fetch.ts"

const text = (s: string) => new TextEncoder().encode(s)

const digestHex = async (algorithm: string, bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest(algorithm, bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")

/**
 * A zip whose entries put their sizes in a data descriptor after the data: stored, or deflated at
 * level 0, whose stored deflate blocks keep the file's bytes as they are.
 */
function zipWithDescriptors(
  files: Record<string, Uint8Array>,
  options: { deflated?: boolean } = {},
): Uint8Array {
  const parts: Uint8Array[] = []
  const zip = new Zip((err, chunk) => {
    if (err) throw err
    parts.push(chunk)
  })
  for (const [name, data] of Object.entries(files)) {
    const file = options.deflated ? new ZipDeflate(name, { level: 0 }) : new ZipPassThrough(name)
    zip.add(file)
    file.push(data, true)
  }
  zip.end()
  return new Uint8Array(parts.flatMap((p) => [...p]))
}

/** A response streaming `bytes` in `size`-byte chunks. */
const chunked = (bytes: Uint8Array, size = 1000) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size))
        controller.close()
      },
    }),
  )

const QUESTIE = {
  name: "Questie",
  source: "github:Questie/Questie",
  flavors: ["classic", "forever"],
  folders: ["Questie"],
}

describe("parseRegistry", () => {
  test("reads an entry and defaults aliases to empty", () => {
    expect(parseRegistry({ addon: [QUESTIE] }, { strict: true })).toEqual({
      entries: [{ ...QUESTIE, aliases: [] }],
      problems: [],
    })
  })

  test("strict mode reports unknown keys and invalid entries; lenient mode drops them", () => {
    const registry = {
      addon: [
        { ...QUESTIE, category: "quests" },
        {
          name: "Direct",
          source: "url:https://example.com/Direct.zip",
          flavors: ["classic"],
          folders: ["Direct"],
        },
        { name: "NoFlavors", source: "wowi:1", flavors: ["vanilla"], folders: [] },
      ],
    }
    const strict = parseRegistry(registry, { strict: true })
    expect(strict.problems).toEqual([
      'addon #1 (Questie): unknown key "category"',
      "addon #2 (Direct): url: sources are not allowed in the registry",
      'addon #3 (NoFlavors): flavor "vanilla" is not one of forever, mainline, classic, bcc, wrath, cata, mists',
      "addon #3 (NoFlavors): folders must be a non-empty array of folder names",
    ])
    expect(strict.entries).toEqual([])
    expect(parseRegistry(registry).entries.map((e) => e.name)).toEqual(["Questie"])
  })

  test("names and aliases share one namespace after normalisation", () => {
    const { entries, problems } = parseRegistry(
      {
        addon: [
          {
            name: "Raider.IO",
            source: "github:RaiderIO/raiderio-addon",
            flavors: ["mainline"],
            folders: ["RaiderIO"],
          },
          {
            name: "Other",
            aliases: ["raider io"],
            source: "wowi:2",
            flavors: ["mainline"],
            folders: ["Other"],
          },
        ],
      },
      { strict: true },
    )
    expect(problems).toEqual(['addon #2 (Other): "raiderio" is already used by Raider.IO'])
    expect(entries.map((e) => e.name)).toEqual(["Raider.IO"])
    expect(normaliseName("Prat-3.0")).toBe("prat30")
  })

  test("reads a disabled reason and rejects an empty one", () => {
    expect(
      parseRegistry({ addon: [{ ...QUESTIE, disabled: "gone" }] }, { strict: true }).entries[0]!
        .disabled,
    ).toBe("gone")
    expect(
      parseRegistry({ addon: [{ ...QUESTIE, disabled: "" }] }, { strict: true }).problems,
    ).toEqual(["addon #1 (Questie): disabled must be a non-empty one-line string"])
  })
})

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
    )
    expect(folders.map((f) => f.name)).toEqual(["Foo", "Foo_Options"])
    expect([...folders[0]!.files.keys()].sort()).toEqual(["Foo.lua", "Foo.toc"])
  })

  test("looks one level down under a single directory that is not an addon", () => {
    const folders = extractAddons(
      zipSync({
        "release-1.0/Foo/Foo.toc": text("## Interface: 11507\n"),
        "release-1.0/Bar/Bar_Mainline.toc": text("## Interface: 110100\n"),
      }),
    )
    expect(folders.map((f) => f.name)).toEqual(["Bar", "Foo"])
  })

  test("rejects zips without addon folders, unsafe paths and corrupt bytes", () => {
    expect(() => extractAddons(zipSync({ "Foo/readme.txt": text("hi") }))).toThrow(
      "no addon folder",
    )
    expect(() =>
      extractAddons(zipSync({ "Foo/Foo.toc": text(""), "../evil.lua": text("") })),
    ).toThrow("escapes the target directory")
    expect(() => extractAddons(zipSync({ "/abs/Foo.toc": text("") }))).toThrow("absolute path")
    expect(() => extractAddons(text("not a zip"))).toThrow(expect.objectContaining({ code: "zip" }))
  })
})

/**
 * Rewrites the uncompressed size `zip` declares for `name`, in the central directory and, unless
 * `directoryOnly`, in the local header.
 */
function setDeclaredSize(
  zip: Uint8Array,
  name: string,
  size: number,
  directoryOnly = false,
): Uint8Array {
  const out = zip.slice()
  const view = new DataView(out.buffer)
  const named = (at: number, length: number) =>
    new TextDecoder().decode(out.subarray(at, at + length)) === name
  let found = 0
  for (let i = 0; i + 46 <= out.length; i++) {
    const signature = view.getUint32(i, true)
    if (signature === 0x04034b50 && !directoryOnly && named(i + 30, view.getUint16(i + 26, true))) {
      view.setUint32(i + 22, size, true)
      found++
    } else if (signature === 0x02014b50 && named(i + 46, view.getUint16(i + 28, true))) {
      view.setUint32(i + 24, size, true)
      found++
    }
  }
  if (found !== (directoryOnly ? 1 : 2)) throw new Error(`no entry ${name}`)
  return out
}

describe("zip limits", () => {
  const big = zipSync({
    "Foo/Foo.toc": text("## Interface: 11507\n"),
    "Foo/big.lua": new Uint8Array(5000),
  })

  test("refuse a small zip that unpacks past the limit and one with too many entries", () => {
    expect(big.length).toBeLessThan(1000)
    expect(() => extractAddons(big, { ...ZIP_LIMITS, maxUnpackedBytes: 1024 })).toThrow(
      expect.objectContaining({
        code: "zip",
        message: expect.stringContaining("unpacks to more than the limit of 1 KiB"),
      }),
    )
    expect(() => extractAddons(big, { ...ZIP_LIMITS, maxEntries: 1 })).toThrow(
      expect.objectContaining({
        code: "zip",
        message: expect.stringContaining("more than the limit of 1 entries"),
      }),
    )
    expect(() => extractAddons(big, { ...ZIP_LIMITS, maxTocBytes: 4 })).toThrow(
      expect.objectContaining({ code: "zip", message: expect.stringContaining(".toc files") }),
    )
  })

  test("keep only .toc files, and stop an entry that unpacks past its declared size", () => {
    const [folder] = extractAddons(big)
    expect(folder!.files.get("big.lua")).toBeUndefined()
    expect(new TextDecoder().decode(folder!.files.get("Foo.toc"))).toBe("## Interface: 11507\n")
    expect(() => extractAddons(setDeclaredSize(big, "Foo/Foo.toc", 5))).toThrow(
      expect.objectContaining({
        code: "zip",
        message: expect.stringContaining("Foo/Foo.toc unpacks to more than the 5 bytes"),
      }),
    )
  })

  test("keep only the ## Interface lines of a .toc, however large it is", () => {
    const data = Array.from(
      { length: 2000 },
      (_, i) => `## X-Data-${i}: ${"x".repeat(100)}\n`,
    ).join("")
    const toc = `\uFEFF## Interface: 11507\r\n${data}## Interface-Cata: 40402\n`
    const zip = zipSync({ "Foo/Foo.toc": [text(toc), { level: 0 }] })
    const [folder] = extractAddons(zip, { ...ZIP_LIMITS, maxTocBytes: 1024 })
    expect(folder!.files.get("Foo.toc")).toEqual(
      text("\uFEFF## Interface: 11507\r\n## Interface-Cata: 40402\n"),
    )
    expect(folderSupportsFlavor(folder!, "cata")).toBe("yes")
    expect(folderSupportsFlavor(folder!, "classic")).toBe("yes")
  })

  test("find ## Interface lines wherever the chunks split them, among many short lines", () => {
    const toc = `\uFEFF## Interface: 11507\r\n${"\n#a\n".repeat(20_000)}##\tINTERFACE-Cata: 40402\n## Title: Foo\n`
    const zip = zipSync({ "Foo/Foo.toc": [text(toc), { level: 0 }] })
    for (const size of [1, 7, 64]) {
      const reader = new ZipReader()
      for (let i = 0; i < zip.length; i += size) reader.push(zip.subarray(i, i + size))
      expect(new TextDecoder().decode(reader.end().get("Foo/Foo.toc"))).toBe(
        "## Interface: 11507\r\n##\tINTERFACE-Cata: 40402\n",
      )
    }
  })

  test("read the central directory from the kept tail of a long stream", () => {
    const zip = zipSync({
      "Foo/Foo.toc": text("## Interface: 11507\n"),
      "Foo/big.lua": crypto.getRandomValues(new Uint8Array(20_000)),
    })
    const reader = new ZipReader({ ...ZIP_LIMITS, maxDirectoryBytes: 512 })
    for (let i = 0; i < zip.length; i += 100) reader.push(zip.subarray(i, i + 100))
    expect([...reader.end().keys()]).toEqual(["Foo/Foo.toc", "Foo/big.lua"])
  })

  test("refuse entry names past the directory limit before the stream ends", () => {
    const names = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`${"x".repeat(100)}/${i}.lua`, text("")]),
    )
    const reader = new ZipReader({ ...ZIP_LIMITS, maxDirectoryBytes: 1024 })
    expect(() => reader.push(zipSync(names))).toThrow(
      expect.objectContaining({
        code: "zip",
        message: expect.stringContaining("central directory is larger"),
      }),
    )
  })

  test("refuse a central directory entry that points into another entry's data", () => {
    const header = (signature: number, length: number, name: Uint8Array) => {
      const out = new Uint8Array(length + name.length)
      new DataView(out.buffer).setUint32(0, signature, true)
      out.set(name, length)
      return { out, view: new DataView(out.buffer) }
    }
    const local = (name: string, data: Uint8Array, extra = new Uint8Array(0)) => {
      const { out, view } = header(0x04034b50, 30, text(name))
      view.setUint16(4, 20, true)
      view.setUint32(18, data.length, true)
      view.setUint32(22, data.length, true)
      view.setUint16(26, text(name).length, true)
      view.setUint16(28, extra.length, true)
      return new Uint8Array([...out, ...extra, ...data])
    }
    const central = (name: string, size: number, offset: number) => {
      const { out, view } = header(0x02014b50, 46, text(name))
      view.setUint32(20, size, true)
      view.setUint32(24, size, true)
      view.setUint16(28, text(name).length, true)
      view.setUint32(42, offset, true)
      return out
    }
    // The client would install the hidden Foo.toc; a stream sees only the decoy after pad.bin.
    const hiddenToc = text("## Interface: 110000\n#\n")
    const hidden = local("Foo/Foo.toc", hiddenToc)
    const pad = local("pad.bin", hidden)
    const decoy = local("Foo/Foo.toc", text("## Interface: 11507\n##\n"))
    const directory = new Uint8Array([
      ...central("pad.bin", hidden.length, 0),
      ...central("Foo/Foo.toc", hiddenToc.length, 30 + "pad.bin".length),
    ])
    const { out: end, view } = header(0x06054b50, 22, new Uint8Array(0))
    view.setUint16(8, 2, true)
    view.setUint16(10, 2, true)
    view.setUint32(12, directory.length, true)
    view.setUint32(16, pad.length + decoy.length, true)
    const pointsElsewhere = expect.objectContaining({
      code: "zip",
      message: expect.stringContaining("points Foo/Foo.toc at another place than its local header"),
    })
    expect(() => extractAddons(new Uint8Array([...pad, ...decoy, ...directory, ...end]))).toThrow(
      pointsElsewhere,
    )

    // The same with the hidden header in pad.bin's extra field, which the central directory does not describe.
    const padded = local("pad.bin", new Uint8Array(0), hidden)
    const directory2 = new Uint8Array([
      ...central("pad.bin", 0, 0),
      ...central("Foo/Foo.toc", hiddenToc.length, 30 + "pad.bin".length),
    ])
    view.setUint32(12, directory2.length, true)
    view.setUint32(16, padded.length + decoy.length, true)
    expect(() =>
      extractAddons(new Uint8Array([...padded, ...decoy, ...directory2, ...end])),
    ).toThrow(pointsElsewhere)
  })

  test("refuse a zip whose local headers and central directory disagree", () => {
    expect(() => extractAddons(setDeclaredSize(big, "Foo/big.lua", 4000, true))).toThrow(
      expect.objectContaining({
        code: "zip",
        message: expect.stringContaining(
          "local headers and central directory disagree about Foo/big.lua",
        ),
      }),
    )
  })

  test("refuse a central directory that does not fit in the kept tail", () => {
    expect(() => extractAddons(big, { ...ZIP_LIMITS, maxDirectoryBytes: 64 })).toThrow(
      expect.objectContaining({
        code: "zip",
        message: expect.stringContaining("central directory is larger"),
      }),
    )
  })

  test("read entries whose sizes follow their data", () => {
    const toc = text("## Interface: 11507\n")
    const zip = zipWithDescriptors({ "Foo/Foo.toc": toc, "Foo/Foo.lua": text("-- foo\n") })
    expect(zip[6]! & 8).toBe(8)
    expect(extractAddons(zip)[0]!.files.get("Foo.toc")).toEqual(toc)
  })

  /** 3000 bytes holding a zip signature in the middle, which a stream takes for the end of the data. */
  const withSignature = (signature: number) => {
    const data = new Uint8Array(3000)
    new DataView(data.buffer).setUint32(1500, signature, true)
    return data
  }

  test("read a deflated entry whose sizes follow its data when its data holds a signature", () => {
    const toc = text("## Interface: 11507\n")
    const zip = zipWithDescriptors(
      { "Foo/art.blp": withSignature(0x04034b50), "Foo/Foo.toc": toc },
      { deflated: true },
    )
    const local = new DataView(zip.buffer)
    expect(local.getUint16(6, true) & 8).toBe(8)
    expect(local.getUint16(8, true)).toBe(8)
    expect([local.getUint32(18, true), local.getUint32(22, true)]).toEqual([0, 0])
    for (const size of [zip.length, 100]) {
      const reader = new ZipReader()
      for (let i = 0; i < zip.length; i += size) reader.push(zip.subarray(i, i + size))
      expect(reader.end()).toEqual(
        new Map([
          ["Foo/art.blp", undefined],
          ["Foo/Foo.toc", toc],
        ]),
      )
    }
  })

  test("read a stored entry whose sizes follow its data when its data holds a signature", () => {
    const toc = text("## Interface: 11507\n")
    const zip = zipWithDescriptors({ "Foo/art.blp": withSignature(0x08074b50), "Foo/Foo.toc": toc })
    expect(extractAddons(zip)[0]!.files).toEqual(
      new Map([
        ["art.blp", undefined],
        ["Foo.toc", toc],
      ]),
    )
  })

  test("do not disable an addon whose data descriptor entry is cut short before the kept tail", () => {
    // Stored, the cut shows only against the central directory; deflated, it fails while streaming.
    for (const [signature, deflated] of [
      [0x08074b50, false],
      [0x04034b50, true],
    ] as const) {
      const zip = zipWithDescriptors(
        {
          "Foo/art.blp": withSignature(signature),
          "Foo/Foo.toc": text("## Interface: 11507\n"),
          "Foo/pad.lua": crypto.getRandomValues(new Uint8Array(4000)),
        },
        { deflated },
      )
      const reader = new ZipReader({ ...ZIP_LIMITS, maxDirectoryBytes: 1024 })
      expect(() => {
        for (let i = 0; i < zip.length; i += 100) reader.push(zip.subarray(i, i + 100))
        reader.end()
      }).toThrow(
        expect.objectContaining({
          code: "network",
          message: expect.stringContaining("Could not check Foo/art.blp"),
        }),
      )
    }
  })

  test("refuse a zip whose data descriptor entries unpack past the limit, wherever they start", () => {
    const zip = zipWithDescriptors(
      {
        "Foo/art.blp": new Uint8Array(3000),
        "Foo/Foo.toc": text("## Interface: 11507\n"),
        "Foo/pad.lua": crypto.getRandomValues(new Uint8Array(4000)),
      },
      { deflated: true },
    )
    const reader = new ZipReader({ ...ZIP_LIMITS, maxDirectoryBytes: 1024, maxUnpackedBytes: 2000 })
    expect(() => {
      for (let i = 0; i < zip.length; i += 100) reader.push(zip.subarray(i, i + 100))
      reader.end()
    }).toThrow(
      expect.objectContaining({
        code: "zip",
        message: expect.stringContaining("unpacks to more than the limit"),
      }),
    )
  })

  test("refuse a zip whose central directory declares more than the limit after the stream lost track", () => {
    const zip = zipWithDescriptors(
      {
        "Foo/art.blp": withSignature(0x04034b50),
        "Foo/Foo.toc": text("## Interface: 11507\n"),
        "Foo/pad.lua": crypto.getRandomValues(new Uint8Array(4000)),
      },
      { deflated: true },
    )
    const reader = new ZipReader({ ...ZIP_LIMITS, maxDirectoryBytes: 1024, maxUnpackedBytes: 5000 })
    expect(() => {
      for (let i = 0; i < zip.length; i += 100) reader.push(zip.subarray(i, i + 100))
      reader.end()
    }).toThrow(
      expect.objectContaining({
        code: "zip",
        message: expect.stringContaining("unpacks to more than the limit"),
      }),
    )
  })

  test("read the entry count and offset from a zip64 end record", () => {
    const plain = zipSync({ "Foo/Foo.toc": text("## Interface: 11507\n") })
    const eocd = plain.length - 22
    const view = new DataView(plain.buffer)
    const record = new DataView(new ArrayBuffer(56))
    record.setUint32(0, 0x06064b50, true)
    record.setBigUint64(32, BigInt(view.getUint16(eocd + 10, true)), true)
    record.setBigUint64(48, BigInt(view.getUint32(eocd + 16, true)), true)
    const locator = new DataView(new ArrayBuffer(20))
    locator.setUint32(0, 0x07064b50, true)
    locator.setBigUint64(8, BigInt(eocd), true)
    const end = plain.slice(eocd)
    const endView = new DataView(end.buffer)
    endView.setUint16(10, 0xffff, true)
    endView.setUint32(16, 0xffffffff, true)
    const zip64 = new Uint8Array([
      ...plain.subarray(0, eocd),
      ...new Uint8Array(record.buffer),
      ...new Uint8Array(locator.buffer),
      ...end,
    ])
    expect(extractAddons(zip64).map((f) => f.name)).toEqual(["Foo"])
  })

  test("read stored entries", () => {
    const stored = zipSync({ "Foo/Foo.toc": [text("## Interface: 11507\n"), { level: 0 }] })
    expect(new TextDecoder().decode(extractAddons(stored)[0]!.files.get("Foo.toc"))).toBe(
      "## Interface: 11507\n",
    )
  })
})

describe("folderSupportsFlavor", () => {
  const folder = (files: Record<string, string>) => ({
    name: "Foo",
    files: new Map(Object.entries(files).map(([k, v]) => [k, text(v)])),
  })

  test("an own-suffix TOC means yes; interface lists decide the rest", () => {
    expect(folderSupportsFlavor(folder({ "Foo_Vanilla.toc": "" }), "classic")).toBe("yes")
    expect(
      folderSupportsFlavor(folder({ "Foo.toc": "## Interface: 11507, 110100\n" }), "mainline"),
    ).toBe("yes")
    expect(folderSupportsFlavor(folder({ "Foo.toc": "## Interface: 11507\n" }), "mainline")).toBe(
      "no",
    )
    expect(folderSupportsFlavor(folder({ "Foo.toc": "## Title: Foo\n" }), "mainline")).toBe(
      "unknown",
    )
    expect(
      folderSupportsFlavor(folder({ "Foo-Classic.toc": "## Interface: 50500\n" }), "mists"),
    ).toBe("yes")
    expect(
      folderSupportsFlavor(
        folder({ "Foo.toc": "## Interface: 11507\n## Interface-Cata: 40402\n" }),
        "cata",
      ),
    ).toBe("yes")
    expect(folderSupportsFlavor(folder({ "Other.toc": "## Interface: 11507\n" }), "classic")).toBe(
      "unknown",
    )
  })
})

describe("downloadZip", () => {
  const zip = zipSync({ "Foo/Foo.toc": text("## Interface: 11507\n") })
  const resolved = {
    source: "wowi:42",
    releaseId: "1.0",
    version: "1.0",
    filename: "Foo-1.0.zip",
    downloadUrl: "https://dl/42",
    flavorVerified: false,
  }

  test("returns the entries when the listed checksums match", async () => {
    const sha256 = await digestHex("SHA-256", zip)
    const md5 = (await digestHex("MD5", zip)).toUpperCase()
    const { fetch } = fakeFetch({ "https://dl/42": () => chunked(zip, 7) })
    const files = await downloadZip({ ...resolved, sha256, md5 }, fetch)
    expect(files.get("Foo/Foo.toc")).toEqual(text("## Interface: 11507\n"))
  })

  test("rejects a checksum mismatch, a web page and a failed download as network errors", async () => {
    const { fetch } = fakeFetch({
      "https://dl/42": () => new Response(zip),
      "https://dl/page": () =>
        new Response("<!DOCTYPE html><html><body>awaiting approval</body></html>"),
    })
    await expect(downloadZip({ ...resolved, md5: "0".repeat(32) }, fetch)).rejects.toMatchObject({
      code: "network",
      message: expect.stringContaining("Checksum mismatch"),
    })
    await expect(downloadZip({ ...resolved, sha256: "0".repeat(64) }, fetch)).rejects.toMatchObject(
      {
        code: "network",
        message: expect.stringContaining("Checksum mismatch"),
      },
    )
    await expect(
      downloadZip({ ...resolved, downloadUrl: "https://dl/page" }, fetch),
    ).rejects.toMatchObject({
      code: "network",
      message: expect.stringContaining("awaiting approval"),
    })
    await expect(
      downloadZip({ ...resolved, downloadUrl: "https://dl/missing" }, fetch),
    ).rejects.toMatchObject({
      code: "network",
      message: expect.stringContaining("HTTP 404"),
    })
  })

  test("stops reading as soon as the zip passes a limit, however long the body is", async () => {
    const big = zipSync({
      "Foo/Foo.toc": text("## Interface: 11507\n"),
      "Foo/big.lua": new Uint8Array(5000),
    })
    let sent = false
    let cancelled = false
    const endless = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(sent ? new Uint8Array(1024) : big)
            sent = true
          },
          cancel() {
            cancelled = true
          },
        }),
      )
    const { fetch } = fakeFetch({ "https://dl/42": endless })
    await expect(
      downloadZip(resolved, fetch, { ...DOWNLOAD_LIMITS, maxUnpackedBytes: 1024 }),
    ).rejects.toMatchObject({
      code: "zip",
      message: expect.stringContaining("unpacks to more than the limit of 1 KiB"),
    })
    expect(cancelled).toBe(true)
  })

  test("gives up on a download past its deadline, before or during the body", async () => {
    const hanging: FetchFn = (_input, init) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)),
      )
    await expect(
      downloadZip(resolved, hanging, { ...DOWNLOAD_LIMITS, timeoutMs: 20 }),
    ).rejects.toMatchObject({
      code: "network",
      message: expect.stringContaining("Download of https://dl/42 failed"),
    })
    let cancelled = false
    const trickle = () =>
      new Response(
        new ReadableStream({
          pull: (controller) =>
            new Promise<void>((resolve) =>
              setTimeout(() => {
                if (!cancelled) controller.enqueue(new Uint8Array(16))
                resolve()
              }, 2),
            ),
          cancel() {
            cancelled = true
          },
        }),
      )
    const { fetch } = fakeFetch({ "https://dl/42": trickle })
    await expect(
      downloadZip(resolved, fetch, { ...DOWNLOAD_LIMITS, timeoutMs: 50 }),
    ).rejects.toMatchObject({
      code: "network",
      message: expect.stringContaining("Download of https://dl/42 failed"),
    })
    expect(cancelled).toBe(true)
  })

  test("rejects a body shorter than its Content-Length", async () => {
    const { fetch } = fakeFetch({
      "https://dl/42": () =>
        new Response(zip, { headers: { "content-length": String(zip.length + 10) } }),
    })
    await expect(downloadZip(resolved, fetch)).rejects.toMatchObject({
      code: "network",
      message: expect.stringContaining(`ended after ${zip.length} of ${zip.length + 10} bytes`),
    })
  })

  test("rejects a zip with an unreadable entry that is not a TOC", async () => {
    const corrupt = zipSync({
      "Foo/Foo.toc": text("## Interface: 11507\n"),
      "Foo/core.lua": new Uint8Array(5000),
    })
    // The first occurrence of the name is in the local header; fflate writes no extra field there.
    const name = text("Foo/core.lua")
    const at = corrupt.findIndex((_, i) => name.every((b, j) => corrupt[i + j] === b))
    // Block type 3 is invalid in deflate.
    corrupt.fill(0xff, at + name.length, at + name.length + 4)
    const { fetch } = fakeFetch({ "https://dl/42": () => new Response(corrupt) })
    await expect(downloadZip(resolved, fetch)).rejects.toMatchObject({
      code: "zip",
      message: expect.stringContaining("Foo/core.lua"),
    })
  })
})

describe("checkEntry", () => {
  const API = "https://api.mmoui.com/v3/game/WOW/filedetails/42.json"
  const DL = "https://cdn.wowinterface.com/downloads/getfile.php?id=42"
  const zip = zipSync({
    "Foo/Foo.toc": text("## Interface: 11507\n## Title: Foo\n"),
    "Foo/Foo.lua": text("-- foo\n"),
  })

  function deps(routes?: Parameters<typeof fakeFetch>[0]) {
    const fake = fakeFetch(
      routes ?? {
        [API]: () =>
          json([
            { UID: 42, UIName: "Foo", UIFileName: "Foo-1.0.zip", UIVersion: "1.0", UIDownload: DL },
          ]),
        [DL]: () => new Response(zip),
      },
    )
    return {
      http: new CachedHttp({ fetch: fake.fetch, maxAgeMs: Infinity }),
      fetch: fake.fetch,
      requests: fake.requests,
    }
  }

  test("passes when the listed flavors and folders match what installs, downloading the zip once", async () => {
    const d = deps()
    const report = await checkEntry(
      { name: "Foo", source: "wowi:42", flavors: ["classic"], folders: ["Foo"], aliases: [] },
      d,
    )
    expect(report.supported).toEqual(["classic"])
    expect(report.folders).toEqual(["Foo"])
    expect(report.mismatches).toEqual([])
    expect(report.defaultName).toBe("Foo")
    expect(d.requests.filter((r) => r.url === DL)).toHaveLength(1)
  })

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
    )
    expect(report.mismatches).toEqual([
      'lists mainline, which does not install: Foo: TOC support is "no"',
      'lists folders ["Foo","Foo_Options"], installs ["Foo"]',
    ])
  })

  test("a disabled entry matches while it installs nowhere and mismatches once it installs", async () => {
    const installs = await checkEntry(
      {
        name: "Foo",
        source: "wowi:42",
        flavors: ["mainline"],
        folders: ["Old"],
        aliases: [],
        disabled: "gone",
      },
      deps(),
    )
    expect(installs.mismatches).toEqual(["is disabled, but installs on classic"])

    const nowhere = await checkEntry(
      {
        name: "Foo",
        source: "wowi:42",
        flavors: ["classic"],
        folders: ["Foo"],
        aliases: [],
        disabled: "gone",
      },
      deps({ [API]: () => new Response("not found", { status: 404 }) }),
    )
    expect(nowhere.supported).toEqual([])
    expect(nowhere.mismatches).toEqual([])
    expect(disabledReason(nowhere, "2026-11-05")).toMatch(
      /^installs on no flavor \(checked 2026-11-05\): /,
    )
  })

  test("a zip without addon folders is a per-flavor reason, not an error", async () => {
    const report = await checkEntry(
      { name: "Foo", source: "wowi:42", flavors: ["classic"], folders: ["Foo"], aliases: [] },
      deps({
        [API]: () =>
          json([
            { UID: 42, UIName: "Foo", UIFileName: "Foo-1.0.zip", UIVersion: "1.0", UIDownload: DL },
          ]),
        [DL]: () => new Response(zipSync({ "readme.txt": text("hi") })),
      }),
    )
    expect(report.supported).toEqual([])
    expect(report.results[0]!.reason).toContain("no addon folder")
  })
})
