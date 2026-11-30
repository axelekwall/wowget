import { env } from "cloudflare:workers";
import { sign } from "hono/jwt";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import { createApp } from "../src/index.ts";
import { fakeFetch, json } from "./helpers/fetch.ts";

const TEAM = "https://wowget-test.cloudflareaccess.com";
const AUD = "test-aud";
// hono checks exp and iat against the real clock.
const NOW = Date.now();
const ORIGIN = "http://localhost";

let privateKey: JsonWebKey;
let otherKey: JsonWebKey;
let certs: { keys: JsonWebKey[] };

async function rsaKey(kid: string) {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const priv = { ...((await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey), kid, alg: "RS256" };
  const pub = { ...((await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey), kid, alg: "RS256" };
  return { priv, pub };
}

beforeAll(async () => {
  const signing = await rsaKey("k1");
  const other = await rsaKey("k2");
  privateKey = signing.priv;
  otherKey = other.priv;
  certs = { keys: [signing.pub] };
});

const accessEnv = { ...env, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };

function token(claims: Record<string, unknown>, key = privateKey) {
  const exp = Math.floor(NOW / 1000) + 600;
  return sign({ iss: TEAM, aud: [AUD], iat: exp - 600, exp, ...claims }, key as never, "RS256");
}
const user = () => token({ email: "admin@example.com", sub: "u1" });
const service = () => token({ common_name: "client.access", sub: "" });

function app() {
  const fake = fakeFetch({ [`${TEAM}/cdn-cgi/access/certs`]: () => json(certs) });
  return createApp({ fetch: fake.fetch, now: () => NOW });
}

async function request(path: string, init: RequestInit & { jwt?: string } = {}, testEnv: Cloudflare.Env = accessEnv) {
  const headers = new Headers(init.headers);
  if (init.jwt) headers.set("cf-access-jwt-assertion", init.jwt);
  return app().request(path, { ...init, headers }, testEnv);
}

function postForm(path: string, fields: [string, string][], jwt: string, origin = ORIGIN) {
  return request(path, {
    method: "POST",
    jwt,
    body: new URLSearchParams(fields).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded", origin },
  });
}

async function registryVersion() {
  const res = await app().request("/v1/registry", {}, env);
  return { etag: res.headers.get("etag"), doc: (await res.json()) as { version: number; addons: { name: string }[] } };
}

describe("admin access", () => {
  test("refuses every request while Access is not configured", async () => {
    const res = await request("/admin/registry", { jwt: await user() }, env);
    expect(res.status).toBe(403);
  });

  test("refuses missing, foreign, expired and wrong-audience tokens", async () => {
    expect((await request("/admin/registry")).status).toBe(403);
    expect((await request("/admin/registry", { jwt: await token({ email: "a@b.c" }, otherKey) })).status).toBe(403);
    expect((await request("/admin/registry", { jwt: await token({ email: "a@b.c", exp: 1 }) })).status).toBe(403);
    expect((await request("/admin/registry", { jwt: await token({ email: "a@b.c", aud: ["other"] }) })).status).toBe(
      403,
    );
    expect(
      (await request("/admin/registry", { jwt: await token({ email: "a@b.c", iss: "https://evil" }) })).status,
    ).toBe(403);
  });

  test("lets a user see the pages but not the API, and a service token only the API", async () => {
    const page = await request("/admin/registry", { jwt: await user() });
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).toContain("Questie");
    expect((await request("/admin/registry", { jwt: await service() })).status).toBe(403);
    const api = await request("/admin/api/version", {
      method: "POST",
      jwt: await user(),
      body: "{}",
      headers: { "content-type": "application/json" },
    });
    expect(api.status).toBe(403);
  });
});

describe("admin registry", () => {
  test("adds an entry, bumps the version and writes an audit row", async () => {
    const before = await registryVersion();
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
      await user(),
    );
    expect(res.status).toBe(303);
    const after = await registryVersion();
    expect(after.doc.version).toBe(before.doc.version + 1);
    expect(after.etag).not.toBe(before.etag);
    expect(after.doc.addons.at(-1)!.name).toBe("TestAddon");
    const audit = await env.DB.prepare("SELECT actor, action, entry FROM audit ORDER BY id DESC LIMIT 1").first();
    expect(audit).toEqual({ actor: "admin@example.com", action: "add", entry: "TestAddon" });
  });

  test("rejects an alias another entry uses as its name, and changes nothing", async () => {
    const before = await registryVersion();
    const res = await postForm(
      "/admin/registry",
      [
        ["name", "Another"],
        ["source", "github:example/another"],
        ["aliases", "questie"],
        ["flavors", "mainline"],
        ["folders", "Another"],
      ],
      await user(),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("is already used by Questie");
    expect((await registryVersion()).doc.version).toBe(before.doc.version);
  });

  test("rejects a source another entry uses, in any case", async () => {
    const res = await postForm(
      "/admin/registry",
      [
        ["name", "Copy"],
        ["source", "github:questie/questie"],
        ["flavors", "mainline"],
        ["folders", "Copy"],
      ],
      await user(),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("is already used by Questie");
  });

  test("disables, enables and deletes an entry", async () => {
    const row = await env.DB.prepare("SELECT id FROM registry_addons WHERE name = 'Questie'").first<{ id: number }>();
    const jwt = await user();
    expect((await postForm(`/admin/registry/${row!.id}/disable`, [["reason", "broken upstream"]], jwt)).status).toBe(
      303,
    );
    let doc = (await registryVersion()).doc as unknown as { addons: { name: string; disabled: string | null }[] };
    expect(doc.addons.find((a) => a.name === "Questie")!.disabled).toBe("broken upstream");
    expect((await postForm(`/admin/registry/${row!.id}/enable`, [], jwt)).status).toBe(303);
    doc = (await registryVersion()).doc as unknown as typeof doc;
    expect(doc.addons.find((a) => a.name === "Questie")!.disabled).toBeNull();
    expect((await postForm(`/admin/registry/${row!.id}/delete`, [], jwt)).status).toBe(303);
    expect((await registryVersion()).doc.addons.some((a) => a.name === "Questie")).toBe(false);
  });

  test("refuses a cross-origin form post", async () => {
    const res = await postForm("/admin/registry/1/delete", [], await user(), "https://evil.example");
    expect(res.status).toBe(403);
  });
});

describe("POST /admin/api/version", () => {
  const sha = "a".repeat(64);
  const document = {
    app: {
      version: "1.2.0",
      url: "https://github.com/axelekwall/wowget/releases/download/v1.2.0/wowget-1.2.0.zip",
      sha256: sha,
    },
    runtime: { version: "7.6.10", assets: { "win-x64": { url: "https://example.com/pwsh.zip", sha256: sha } } },
    installers: { ps1: "https://example.com/install.ps1", sh: "https://example.com/install.sh" },
  };
  const publish = async (body: unknown) =>
    request("/admin/api/version", {
      method: "POST",
      jwt: await service(),
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    });

  test("stores the document /v1/version serves and audits the client ID", async () => {
    const res = await publish(document);
    expect(res.status).toBe(200);
    const served = await app().request("/v1/version", {}, env);
    expect(await served.json()).toEqual(document);
    const audit = await env.DB.prepare("SELECT actor, action FROM audit ORDER BY id DESC LIMIT 1").first();
    expect(audit).toEqual({ actor: "client.access", action: "publish" });
  });

  test("rejects a document of the wrong shape", async () => {
    const res = await publish({ ...document, app: { ...document.app, sha256: "nope" } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("bad_request");
  });
});
