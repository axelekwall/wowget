/**
 * `AGENTS.md`'s command block and `package.json` say the same thing.
 *
 * The block is the first thing an agent reads and the last thing anyone
 * remembers to update. A command nobody documented is a command nobody runs,
 * and a documented command that no longer exists sends the reader after a
 * script that is not there. Each line of the block runs one script with
 * `vp run <script>`.
 *
 * Managed by app-kit: `app-kit sync` writes this file and a test fails when it
 * drifts. Change it in the app-kit repository.
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, test } from "vite-plus/test"

const ROOT = join(import.meta.dirname, "..")
if (!existsSync(join(ROOT, "AGENTS.md"))) {
  // An app in a subdirectory keeps its own command block beside its package.json.
  throw new Error(`No AGENTS.md beside ${join(ROOT, "package.json")} to hold its command block.`)
}
const AGENTS = readFileSync(join(ROOT, "AGENTS.md"), "utf8")
const PACKAGE = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))

/** The script each line of the block invokes, in the order the block lists them. */
function documentedCommands(markdown: string): string[] {
  const block = /## Commands\s*\n+```\n([\s\S]*?)```/.exec(markdown)
  if (block === null) throw new Error("No fenced command block under a `## Commands` heading")

  const commands: string[] = []
  for (const line of (block[1] ?? "").split("\n")) {
    const invocation = /^vp run ([\w:-]+)/.exec(line.trim())
    if (invocation?.[1] !== undefined) commands.push(invocation[1])
  }
  return commands
}

describe("the command block in AGENTS.md", () => {
  test("documents every script in package.json, and no script that is gone", () => {
    expect([...documentedCommands(AGENTS)].sort()).toEqual(
      Object.keys(PACKAGE.scripts as Record<string, string>).sort(),
    )
  })

  test("lists each command once", () => {
    const documented = documentedCommands(AGENTS)
    expect(documented).toEqual([...new Set(documented)])
  })
})
