import { join } from "node:path"

import { fmt, lint } from "@axelekwall/app-kit/vite-plus"
import { cloudflare } from "@cloudflare/vite-plugin"
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin"
import { defineConfig } from "vite-plus"

export default defineConfig({
  // Dev and build use the Vite plugin; tests run the Worker through the Vitest integration.
  plugins: process.env.VITEST ? [] : [cloudflare()],
  test: {
    projects: [
      {
        // The Worker in workerd, against a local D1 database.
        extends: true,
        plugins: [
          cloudflareTest(async () => ({
            config: true,
            miniflare: {
              bindings: {
                TEST_MIGRATIONS: await readD1Migrations(join(import.meta.dirname, "migrations")),
              },
            },
          })),
        ],
        test: {
          name: "workerd",
          include: ["test/**/*.test.ts"],
          setupFiles: ["./test/apply-migrations.ts"],
          // app-kit's contract suite and these tests share one Vitest.
          server: { deps: { inline: ["@axelekwall/app-kit"] } },
        },
      },
      {
        // app-kit's managed tests, which read the checkout's files on Node.
        extends: true,
        test: {
          name: "node",
          include: ["tests/*.test.ts"],
        },
      },
    ],
  },
  fmt: {
    ...fmt,
    ignorePatterns: [...(fmt.ignorePatterns ?? []), "test/fixtures/**"],
  },
  lint: {
    ...lint,
    ignorePatterns: [".cloudflare/**"],
  },
})
