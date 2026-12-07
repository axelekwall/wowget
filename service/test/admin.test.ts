import { env } from "cloudflare:workers"
import { describe, expect, test } from "vite-plus/test"

import { createApp } from "../src/index.ts"

const ADMIN_KEY = "admin-key-for-tests-0123456789"
const RELEASE_KEY = "release-key-for-tests-0123456789"
const ORIGIN = "http://localhost"
const keyEnv = { ...env, ADMIN_KEY, RELEASE_KEY }

const app = () => createApp()

function request(path: string, init: RequestInit = {}, testEnv: Cloudflare.Env = keyEnv) {
  return app().request(path, init, testEnv)
}

async function signIn(key = ADMIN_KEY, ip = "203.0.113.1") {
  return request("/admin/login", {
    method: "POST",
    body: new URLSearchParams({ key }).toString(),
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: ORIGIN,
      "cf-connecting-ip": ip,
    },
  })
}

let sessions = 0
async function session() {
  // A fresh address each time keeps the tests under the sign-in rate limit.
  const res = await signIn(ADMIN_KEY, `198.51.100.${++sessions}`)
  return res.headers.get("set-cookie")!.split(";")[0]!
}

async function postForm(
  path: string,
  fields: [string, string][],
  cookie?: string,
  origin = ORIGIN,
) {
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    origin,
  }
  if (cookie !== undefined) headers.cookie = cookie
  return request(path, { method: "POST", body: new URLSearchParams(fields).toString(), headers })
}

async function registryVersion() {
  const res = await app().request("/v1/registry", {}, env)
  return {
    etag: res.headers.get("etag"),
    doc: (await res.json()) as { version: number; addons: { name: string }[] },
  }
}

describe("admin sign-in", () => {
  test("refuses the pages while ADMIN_KEY is unset", async () => {
    expect((await request("/admin/registry", {}, env)).status).toBe(403)
  })

  test("sends a request without a session to the sign-in page", async () => {
    const res = await request("/admin/registry")
    expect(res.status).toBe(303)
    expect(res.headers.get("location")).toBe("/admin/login")
  })

  test("refuses a wrong key and a forged or expired cookie", async () => {
    const wrong = await signIn("not-the-key", "203.0.113.2")
    expect(wrong.status).toBe(403)
    expect(wrong.headers.get("set-cookie")).toBeNull()
    const forged = `wowget_admin=9999999999.${"0".repeat(64)}`
    expect((await request("/admin/registry", { headers: { cookie: forged } })).status).toBe(303)
    const valid = await session()
    const old = createApp({ now: () => Date.now() + 8 * 24 * 3600 * 1000 })
    expect(
      (await old.request("/admin/registry", { headers: { cookie: valid } }, keyEnv)).status,
    ).toBe(303)
  })

  test("signs in with the admin key and shows the registry", async () => {
    const res = await signIn(ADMIN_KEY, "203.0.113.3")
    expect(res.status).toBe(303)
    expect(res.headers.get("set-cookie")).toMatch(/HttpOnly/)
    const page = await request("/admin/registry", { headers: { cookie: await session() } })
    expect(page.status).toBe(200)
    expect(page.headers.get("cache-control")).toBe("no-store")
    expect(await page.text()).toContain("Questie")
  })

  test("a session from another key does not sign in", async () => {
    const cookie = await session()
    const res = await request(
      "/admin/registry",
      { headers: { cookie } },
      { ...keyEnv, ADMIN_KEY: "rotated-key" },
    )
    expect(res.status).toBe(303)
  })
})

describe("admin registry", () => {
  test("adds an entry, bumps the version and writes an audit row", async () => {
    const before = await registryVersion()
    const res = await postForm(
      "/admin/registry",
      [
        ["name", "TestAddon"],
        ["source", "github:example/test-addon"],
        ["aliases", "ta, testy"],
        ["flavors", "mainline"],
        ["flavors", "classic"],
        ["folders", "TestAddon"],
        ["description", "A test."],
      ],
      await session(),
    )
    expect(res.status).toBe(303)
    const after = await registryVersion()
    expect(after.doc.version).toBe(before.doc.version + 1)
    expect(after.etag).not.toBe(before.etag)
    expect(after.doc.addons.at(-1)!.name).toBe("TestAddon")
    const audit = await env.DB.prepare(
      "SELECT actor, action, entry FROM audit ORDER BY id DESC LIMIT 1",
    ).first()
    expect(audit).toEqual({ actor: "admin", action: "add", entry: "TestAddon" })
  })

  test("rejects an alias another entry uses as its name, and changes nothing", async () => {
    const before = await registryVersion()
    const res = await postForm(
      "/admin/registry",
      [
        ["name", "Another"],
        ["source", "github:example/another"],
        ["aliases", "questie"],
        ["flavors", "mainline"],
        ["folders", "Another"],
      ],
      await session(),
    )
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("is already used by Questie")
    expect((await registryVersion()).doc.version).toBe(before.doc.version)
  })

  test("rejects a source another entry uses, in any case", async () => {
    const res = await postForm(
      "/admin/registry",
      [
        ["name", "Copy"],
        ["source", "github:questie/questie"],
        ["flavors", "mainline"],
        ["folders", "Copy"],
      ],
      await session(),
    )
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("is already used by Questie")
  })

  test("disables, enables and deletes an entry", async () => {
    const row = await env.DB.prepare(
      "SELECT id FROM registry_addons WHERE name = 'Questie'",
    ).first<{ id: number }>()
    const cookie = await session()
    expect(
      (
        await postForm(
          `/admin/registry/${row!.id}/disable`,
          [["reason", "broken upstream"]],
          cookie,
        )
      ).status,
    ).toBe(303)
    let doc = (await registryVersion()).doc as unknown as {
      addons: { name: string; disabled: string | null }[]
    }
    expect(doc.addons.find((a) => a.name === "Questie")!.disabled).toBe("broken upstream")
    expect((await postForm(`/admin/registry/${row!.id}/enable`, [], cookie)).status).toBe(303)
    doc = (await registryVersion()).doc as unknown as typeof doc
    expect(doc.addons.find((a) => a.name === "Questie")!.disabled).toBeNull()
    expect((await postForm(`/admin/registry/${row!.id}/delete`, [], cookie)).status).toBe(303)
    expect((await registryVersion()).doc.addons.some((a) => a.name === "Questie")).toBe(false)
  })

  test("starts a re-check of one entry", async () => {
    const row = await env.DB.prepare("SELECT id FROM registry_addons ORDER BY id LIMIT 1").first<{
      id: number
    }>()
    const res = await postForm(`/admin/registry/${row!.id}/recheck`, [], await session())
    expect(res.status).toBe(303)
    expect(res.headers.get("location")).toBe(`/admin/registry/${row!.id}?recheck=1`)
  })

  test("refuses a cross-origin form post", async () => {
    const res = await postForm(
      "/admin/registry/1/delete",
      [],
      await session(),
      "https://evil.example",
    )
    expect(res.status).toBe(403)
  })
})

describe("POST /admin/api/version", () => {
  const sha = "a".repeat(64)
  const document = {
    app: {
      version: "1.2.0",
      url: "https://github.com/axelekwall/wowget/releases/download/v1.2.0/wowget-1.2.0.zip",
      sha256: sha,
    },
    runtime: {
      version: "7.6.10",
      assets: { "win-x64": { url: "https://example.com/pwsh.zip", sha256: sha } },
    },
    installers: { ps1: "https://example.com/install.ps1", sh: "https://example.com/install.sh" },
  }
  const publish = async (body: unknown, key = RELEASE_KEY) =>
    request("/admin/api/version", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    })

  test("refuses the admin key and a missing key", async () => {
    expect((await publish(document, ADMIN_KEY)).status).toBe(403)
    const res = await request("/admin/api/version", {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json" },
    })
    expect(res.status).toBe(403)
  })

  test("stores the document /v1/version serves and audits the client ID", async () => {
    const res = await publish(document)
    expect(res.status).toBe(200)
    const served = await app().request("/v1/version", {}, env)
    expect(await served.json()).toEqual(document)
    const audit = await env.DB.prepare(
      "SELECT actor, action FROM audit ORDER BY id DESC LIMIT 1",
    ).first()
    expect(audit).toEqual({ actor: "release", action: "publish" })
  })

  test("stores the document in schema order without unknown keys", async () => {
    const { installers, runtime, app: appPart } = document
    const shuffled = {
      installers,
      extra: true,
      runtime,
      app: { sha256: appPart.sha256, url: appPart.url, version: "1.2.5" },
    }
    expect((await publish(shuffled)).status).toBe(200)
    const row = await env.DB.prepare("SELECT body FROM app_version WHERE id = 1").first<{
      body: string
    }>()
    expect(row!.body).toBe(
      JSON.stringify({ ...document, app: { ...document.app, version: "1.2.5" } }),
    )
  })

  test("refuses an older version than the one announced, and accepts the same one again", async () => {
    expect(
      (await publish({ ...document, app: { ...document.app, version: "1.3.0" } })).status,
    ).toBe(200)
    const older = await publish(document)
    expect(older.status).toBe(409)
    expect(((await older.json()) as { error: { code: string } }).error.code).toBe("conflict")
    expect(
      (await publish({ ...document, app: { ...document.app, version: "1.3.0" } })).status,
    ).toBe(200)
  })

  test("rejects a document of the wrong shape", async () => {
    const res = await publish({ ...document, app: { ...document.app, sha256: "nope" } })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("bad_request")
  })
})

describe("admin request size", () => {
  test("refuses a sign-in body over the cap", async () => {
    const res = await signIn("k".repeat(65 * 1024), "192.0.2.10")
    expect(res.status).toBe(413)
  })
})
