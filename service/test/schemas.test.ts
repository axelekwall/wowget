import { describe, expect, test } from "vite-plus/test"

import { VersionSchema } from "../src/admin/operations.ts"
import { ItemSchema, ResolveRequestSchema } from "../src/resolve.ts"

describe("resolve item schema", () => {
  const item = { source: "github:Questie/Questie", flavor: "classic" }

  test("defaults prerelease to false and pin to null", () => {
    expect(ItemSchema.parse(item)).toEqual({ ...item, prerelease: false, pin: null })
    expect(ItemSchema.parse({ ...item, pin: null }).pin).toBeNull()
  })

  test("drops unknown keys", () => {
    expect(ItemSchema.parse({ ...item, extra: 1 })).not.toHaveProperty("extra")
  })

  test("does not coerce", () => {
    expect(ItemSchema.safeParse({ ...item, prerelease: "true" }).success).toBe(false)
    expect(ItemSchema.safeParse({ ...item, prerelease: 1 }).success).toBe(false)
    expect(ItemSchema.safeParse({ ...item, source: 1 }).success).toBe(false)
  })

  test("bounds source and pin", () => {
    expect(ItemSchema.safeParse({ ...item, source: "x".repeat(301) }).success).toBe(false)
    expect(ItemSchema.safeParse({ ...item, pin: "" }).success).toBe(false)
    expect(ItemSchema.safeParse({ ...item, pin: "x".repeat(301) }).success).toBe(false)
  })

  test("the request needs an items array", () => {
    expect(ResolveRequestSchema.safeParse({ items: "nope" }).success).toBe(false)
    expect(ResolveRequestSchema.safeParse({}).success).toBe(false)
  })
})

describe("version document schema", () => {
  const sha = "a".repeat(64)
  const document = {
    app: { version: "1.2.0", url: "https://example.com/wowget.zip", sha256: sha },
    runtime: {
      version: "7.6.10",
      assets: { "win-x64": { url: "https://example.com/pwsh.zip", sha256: sha } },
    },
    installers: { ps1: "https://example.com/install.ps1", sh: "https://example.com/install.sh" },
  }

  test("keeps URLs as given", () => {
    const padded = {
      ...document,
      installers: { ...document.installers, sh: " https://example.com/install.sh" },
    }
    expect(VersionSchema.parse(padded).installers.sh).toBe(" https://example.com/install.sh")
  })

  test("rejects a string that is not a URL", () => {
    expect(
      VersionSchema.safeParse({ ...document, app: { ...document.app, url: "not a url" } }).success,
    ).toBe(false)
  })

  test("rejects a version that is not x.y.z", () => {
    expect(
      VersionSchema.safeParse({ ...document, app: { ...document.app, version: "1.2" } }).success,
    ).toBe(false)
  })
})
