import { introspectWorkflowInstance } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { describe, expect, test } from "vite-plus/test"

import { database } from "../src/db/index.ts"
import type { EntryReport } from "../src/registry-check/check.ts"
import { recordCheck } from "../src/registry-check/record.ts"

const NOW = new Date("2026-12-01T06:00:00Z")

async function seen(name: string) {
  return (await env.DB.prepare("SELECT updated_at FROM registry_addons WHERE name = ?")
    .bind(name)
    .first<{
      updated_at: string
    }>())!.updated_at
}

async function entry(name: string) {
  return (await env.DB.prepare("SELECT * FROM registry_addons WHERE name = ?").bind(name).first<{
    id: number
    flavors: string
    folders: string
    disabled: string | null
    checked_at: string | null
    updated_at: string
  }>())!
}
const version = async () =>
  Number(
    (await env.DB.prepare("SELECT value FROM registry_meta WHERE key = 'version'").first<{
      value: string
    }>())!.value,
  )
const check = (id: number) =>
  env.DB.prepare("SELECT outcome, detail FROM registry_checks WHERE entry_id = ?").bind(id).first()

function report(
  name: string,
  supported: string[],
  folders: string[],
  mismatches: string[],
): EntryReport {
  return {
    name,
    results: supported.map((f) => ({ flavor: f as never, folders })),
    supported: supported as never,
    folders,
    mismatches,
  }
}

describe("recordCheck", () => {
  test("marks a matching entry checked and changes nothing else", async () => {
    const { id } = await entry("Questie")
    const before = await version()
    expect(
      await recordCheck(
        database(env.DB),
        id,
        { report: report("Questie", [], [], []), seen: await seen("Questie") },
        NOW,
      ),
    ).toBe("ok")
    expect((await entry("Questie")).checked_at).toBe(NOW.toISOString())
    expect(await version()).toBe(before)
    expect(await check(id)).toEqual({ outcome: "ok", detail: null })
  })

  test("applies the flavors and folders found, bumps the version and audits", async () => {
    const { id } = await entry("Questie")
    const before = await version()
    const found = report("Questie", ["classic"], ["Questie"], ["installs on classic only"])
    expect(
      await recordCheck(database(env.DB), id, { report: found, seen: await seen("Questie") }, NOW),
    ).toBe("updated")
    const after = await entry("Questie")
    expect(JSON.parse(after.flavors)).toEqual(["classic"])
    expect(JSON.parse(after.folders)).toEqual(["Questie"])
    expect(await version()).toBe(before + 1)
    const audit = await env.DB.prepare(
      "SELECT actor, action, entry FROM audit ORDER BY id DESC LIMIT 1",
    ).first()
    expect(audit).toEqual({ actor: "registry-check", action: "update", entry: "Questie" })
  })

  test("disables an entry that installs on no flavor, and enables it when it installs again", async () => {
    const { id } = await entry("Questie")
    const none: EntryReport = {
      name: "Questie",
      results: [{ flavor: "classic", reason: "no release" }],
      supported: [],
      folders: [],
      mismatches: ["installs on no flavor"],
    }
    expect(
      await recordCheck(database(env.DB), id, { report: none, seen: await seen("Questie") }, NOW),
    ).toBe("failing")
    expect((await entry("Questie")).disabled).toBeNull()
    expect(
      await recordCheck(database(env.DB), id, { report: none, seen: await seen("Questie") }, NOW),
    ).toBe("disabled")
    expect((await entry("Questie")).disabled).toBe(
      "installs on no flavor (checked 2026-12-01): no release",
    )
    const v = await version()
    expect(
      await recordCheck(
        database(env.DB),
        id,
        { report: { ...none, mismatches: [] }, seen: await seen("Questie") },
        NOW,
      ),
    ).toBe("disabled")
    expect(await version()).toBe(v)
    const back = report(
      "Questie",
      ["classic"],
      ["Questie"],
      ["is disabled, but installs on classic"],
    )
    expect(
      await recordCheck(database(env.DB), id, { report: back, seen: await seen("Questie") }, NOW),
    ).toBe("enabled")
    expect((await entry("Questie")).disabled).toBeNull()
  })

  test("leaves an entry disabled by hand, and one edited during the check, alone", async () => {
    const { id } = await entry("Questie")
    await env.DB.prepare(
      "UPDATE registry_addons SET disabled = 'installs on no flavor (by hand)', updated_at = 'x' WHERE id = ?",
    )
      .bind(id)
      .run()
    const installs = report(
      "Questie",
      ["classic"],
      ["Questie"],
      ["is disabled, but installs on classic"],
    )
    expect(await recordCheck(database(env.DB), id, { report: installs, seen: "x" }, NOW)).toBe("ok")
    expect((await entry("Questie")).disabled).toBe("installs on no flavor (by hand)")
    expect(await recordCheck(database(env.DB), id, { report: installs, seen: "older" }, NOW)).toBe(
      "stale",
    )
    expect((await entry("Questie")).disabled).toBe("installs on no flavor (by hand)")
  })

  test("leaves the entry as it was after a failed check", async () => {
    const before = await entry("Questie")
    const v = await version()
    expect(
      await recordCheck(database(env.DB), before.id, { error: "GitHub rate limit" }, NOW),
    ).toBe("error")
    expect(await entry("Questie")).toEqual(before)
    expect(await version()).toBe(v)
    expect(await check(before.id)).toEqual({ outcome: "error", detail: '"GitHub rate limit"' })
  })
})

test("the Workflow records each entry's check and an error for a check that keeps failing", async () => {
  const questie = await entry("Questie")
  const others = (await env.DB.prepare("SELECT id FROM registry_addons WHERE id != ? LIMIT 1")
    .bind(questie.id)
    .first<{
      id: number
    }>())!
  const id = "check-two"
  await using instance = await introspectWorkflowInstance(env.REGISTRY_CHECK, id)
  await instance.modify(async (m) => {
    await m.disableRetryDelays()
    await m.mockStepResult(
      { name: `check ${questie.id}` },
      { report: report("Questie", [], [], []), seen: questie.updated_at },
    )
    await m.mockStepError({ name: `check ${others.id}` }, new Error("upstream down"))
  })
  await env.REGISTRY_CHECK.create({ id, params: { entryIds: [questie.id, others.id] } })
  await instance.waitForStatus("complete")
  expect(await instance.getOutput()).toEqual({ [questie.id]: "ok", [others.id]: "error" })
  expect(((await check(others.id)) as { outcome: string }).outcome).toBe("error")
})
