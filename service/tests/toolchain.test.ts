/**
 * Node and pnpm are pinned, and every place that names them names the same
 * version.
 *
 * `.node-version` is what CI installs, `engines` is the Node major
 * `package.json` accepts, `packageManager` is the pnpm CI and Vite+ install, and
 * `mise.toml`, where the app has one, is what a contributor's version manager
 * selects for this directory. Bumping one and forgetting another runs the suite
 * locally on a toolchain that CI never sees.
 *
 * Managed by app-kit: `app-kit sync` writes this file and a test fails when it
 * drifts. Change it in the app-kit repository.
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, test } from "vite-plus/test"

const ROOT = join(import.meta.dirname, "..")
const read = (path: string) => readFileSync(join(ROOT, path), "utf8")

const NODE = read(".node-version").trim()
const PACKAGE = JSON.parse(read("package.json")) as {
  packageManager?: string
  engines?: { node?: string }
}
/** The `name = "version"` lines of mise.toml's `[tools]` table; null without a mise.toml. */
const MISE: Record<string, string> | null = existsSync(join(ROOT, "mise.toml"))
  ? Object.fromEntries(
      [
        ...(/^\[tools\]\n((?:(?!\[).*\n?)*)/m.exec(read("mise.toml"))?.[1] ?? "").matchAll(
          /^(\w+)\s*=\s*"([^"]*)"/gm,
        ),
      ].map(([, tool, version]) => [tool, version]),
    )
  : null

describe("the pinned Node version", () => {
  test("is an exact version", () => {
    expect(NODE).toMatch(/^\d+\.\d+\.\d+$/)
  })

  test.skipIf(MISE === null)("is the one mise.toml selects", () => {
    expect(MISE?.node).toBe(NODE)
  })

  test("is the major package.json's engines accepts", () => {
    expect(PACKAGE.engines?.node).toBe(`>=${NODE.split(".")[0]}`)
  })
})

describe("the pinned pnpm version", () => {
  test("is an exact version, declared as the package manager", () => {
    expect(PACKAGE.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/)
  })

  test.skipIf(MISE === null)("is the one mise.toml selects", () => {
    expect(`pnpm@${MISE?.pnpm}`).toBe(PACKAGE.packageManager)
  })
})
