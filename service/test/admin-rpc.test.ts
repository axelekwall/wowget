import { env, exports } from "cloudflare:workers"
import { describe, expect, test } from "vite-plus/test"

import { publishVersion } from "../src/admin/operations.ts"
import { database } from "../src/db/index.ts"
import { createApp } from "../src/index.ts"

const rpc = exports.AdminRpc

const input = (name: string) => ({
  name,
  source: `github:Example/${name}`,
  aliases: [],
  flavors: ["mainline"],
  folders: [name],
})

async function lastAudit() {
  return env.DB.prepare("SELECT actor, action, entry FROM audit ORDER BY id DESC LIMIT 1").first()
}

describe("AdminRpc entries", () => {
  test("lists the entries with their latest check and the registry version", async () => {
    const { version, entries } = await rpc.listEntries()
    expect(typeof version).toBe("number")
    expect(entries.some((e) => e.name === "Questie")).toBe(true)
    expect(entries.every((e) => "check" in e)).toBe(true)
    expect(await rpc.getEntry(entries[0]!.id)).toMatchObject({ name: entries[0]!.name })
    expect(await rpc.getEntry(999_999)).toBeNull()
    expect(await rpc.getEntry(-1)).toBeNull()
  })

  test("creates, updates, disables, enables and deletes an entry, audited under the caller's actor", async () => {
    const before = (await rpc.listEntries()).version
    const created = await rpc.createEntry("someone", input("RpcAddon"))
    if (!created.ok) throw new Error(created.problems.join("; "))
    expect(await lastAudit()).toEqual({ actor: "someone", action: "add", entry: "RpcAddon" })
    expect((await rpc.listEntries()).version).toBe(before + 1)

    const updated = await rpc.updateEntry("someone", created.id, {
      ...input("RpcAddon"),
      description: "Edited.",
    })
    expect(updated).toEqual({ ok: true, id: created.id })
    expect((await rpc.getEntry(created.id))!.description).toBe("Edited.")

    expect(await rpc.disableEntry("someone", created.id, "broken")).toEqual({
      ok: true,
      id: created.id,
    })
    expect((await rpc.getEntry(created.id))!.disabled).toBe("broken")
    expect(await rpc.enableEntry("someone", created.id)).toEqual({ ok: true, id: created.id })
    expect((await rpc.getEntry(created.id))!.disabled).toBeUndefined()
    expect(await rpc.deleteEntry("other", created.id)).toEqual({ ok: true, id: created.id })
    expect(await lastAudit()).toEqual({ actor: "other", action: "delete", entry: "RpcAddon" })
    expect(await rpc.getEntry(created.id)).toBeNull()
  })

  test("reports invalid arguments and registry problems without changing anything", async () => {
    const before = (await rpc.listEntries()).version
    const unknownKey = await rpc.createEntry("someone", { ...input("Typo"), folder: ["Typo"] })
    expect(unknownKey).toMatchObject({ ok: false, code: "invalid" })
    const wrongType = await rpc.createEntry("someone", { ...input("Typo"), flavors: ["nope"] })
    expect(wrongType.ok === false && wrongType.problems[0]).toMatch(/^input\.flavors\.0: /)
    expect(await rpc.createEntry("", input("NoActor"))).toMatchObject({
      ok: false,
      code: "invalid",
    })
    expect(await rpc.createEntry("  ", input("NoActor"))).toMatchObject({
      ok: false,
      code: "invalid",
    })
    expect(await rpc.createEntry("a\nb", input("NoActor"))).toMatchObject({
      ok: false,
      code: "invalid",
    })
    const comma = await rpc.createEntry("someone", { ...input("Comma"), folders: ["A, B"] })
    expect(comma.ok === false && comma.problems[0]).toMatch(/^input\.folders\.0: /)
    expect(await rpc.createEntry("someone", { ...input("Blank"), aliases: [" "] })).toMatchObject({
      ok: false,
    })
    expect(await rpc.createEntry("someone", { ...input("Clash"), name: "Questie" })).toMatchObject({
      ok: false,
      code: "invalid",
    })
    expect(await rpc.disableEntry("someone", 1, " ")).toMatchObject({ ok: false, code: "invalid" })
    expect(await rpc.deleteEntry("someone", 999_999)).toMatchObject({
      ok: false,
      code: "not_found",
    })
    expect((await rpc.listEntries()).version).toBe(before)
  })

  test("starts a re-check once per entry and minute", async () => {
    const { entries } = await rpc.listEntries()
    const first = await rpc.recheckEntry(entries[0]!.id)
    if (!first.ok) throw new Error(first.problems.join("; "))
    expect(first.instanceId).toMatch(new RegExp(`^recheck-${entries[0]!.id}-\\d{12}$`))
    // A second call in the same minute finds the instance instead of failing to create it again.
    expect(await rpc.recheckEntry(entries[0]!.id)).toMatchObject({ ok: true })
    expect(await rpc.recheckEntry(999_999)).toMatchObject({ ok: false, code: "not_found" })
  })

  test("reads the audit log newest first", async () => {
    await rpc.createEntry("auditor", input("AuditAddon"))
    const rows = await rpc.auditLog(1)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor: "auditor", action: "add", entry: "AuditAddon" })
    expect((await rpc.auditLog(0)).length).toBeGreaterThan(1)
  })
})

describe("AdminRpc.publishVersion", () => {
  const sha = "b".repeat(64)
  const document = (version: string) => ({
    app: { version, url: "https://example.com/wowget.zip", sha256: sha },
    runtime: { version: "7.6.10", assets: {} },
    installers: { ps1: "https://example.com/install.ps1", sh: "https://example.com/install.sh" },
  })

  test("stores the document, audits the actor, and refuses an older version", async () => {
    expect(await rpc.publishVersion("release", document("2.0.0"))).toEqual({
      ok: true,
      version: "2.0.0",
    })
    expect(await lastAudit()).toEqual({ actor: "release", action: "publish", entry: null })
    const served = await createApp().request("/v1/version", {}, env)
    expect(await served.json()).toEqual(document("2.0.0"))
    expect(await rpc.publishVersion("release", document("1.9.0"))).toMatchObject({
      ok: false,
      code: "conflict",
    })
  })

  test("does not overwrite a newer version published while it checked", async () => {
    expect(await rpc.publishVersion("release", document("5.0.0"))).toMatchObject({ ok: true })
    let raced = false
    // A database whose first batch lands after another publication of a newer version.
    const binding = new Proxy(env.DB, {
      get(target, key) {
        if (key !== "batch") return Reflect.get(target, key).bind(target)
        return async (statements: D1PreparedStatement[]) => {
          if (!raced) {
            raced = true
            await publishVersion(database(env.DB), document("5.2.0"), "release", new Date())
          }
          return target.batch(statements)
        }
      },
    })
    expect(
      await publishVersion(database(binding), document("5.1.0"), "release", new Date()),
    ).toMatchObject({
      ok: false,
      code: "conflict",
    })
    const stored = await env.DB.prepare("SELECT body FROM app_version WHERE id = 1").first<{
      body: string
    }>()
    expect(JSON.parse(stored!.body).app.version).toBe("5.2.0")
  })

  test("refuses a document JSON cannot hold", async () => {
    const odd = { ...document("4.0.0"), runtime: { version: 1n, assets: {} } }
    expect(await rpc.publishVersion("release", odd)).toEqual({
      ok: false,
      code: "invalid",
      problems: ["The document is not JSON."],
    })
  })

  test("refuses a document over 64 KiB", async () => {
    const big = { ...document("4.0.0"), runtime: { version: "x".repeat(70 * 1024), assets: {} } }
    expect(await rpc.publishVersion("release", big)).toMatchObject({ ok: false, code: "invalid" })
  })

  test("refuses a document of the wrong shape", async () => {
    const result = await rpc.publishVersion("release", {
      ...document("3.0.0"),
      app: { version: "3" },
    })
    expect(result).toMatchObject({ ok: false, code: "invalid" })
    expect(result.ok === false && result.problems[0]).toMatch(/^Invalid version document at app\./)
  })
})

describe("AdminRpc entry input", () => {
  test("is trimmed as the admin form trims it", async () => {
    const created = await rpc.createEntry(" trimmer ", {
      ...input("TrimAddon"),
      name: " TrimAddon ",
      folders: [" TrimAddon "],
    })
    if (!created.ok) throw new Error(created.problems.join("; "))
    expect(await rpc.getEntry(created.id)).toMatchObject({
      name: "TrimAddon",
      folders: ["TrimAddon"],
    })
    expect(await lastAudit()).toMatchObject({ actor: "trimmer" })
  })
})
