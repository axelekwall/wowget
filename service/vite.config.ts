import { cloudflare } from "@cloudflare/vite-plugin";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { join } from "node:path";
import { defineConfig } from "vite-plus";

export default defineConfig({
  // Tests run the Worker through the Vitest integration; dev and build use the Vite plugin.
  plugins: process.env.VITEST
    ? [
        cloudflareTest(async () => ({
          wrangler: { configPath: "./wrangler.jsonc" },
          miniflare: {
            bindings: {
              TEST_MIGRATIONS: await readD1Migrations(join(import.meta.dirname, "migrations")),
            },
          },
        })),
      ]
    : [cloudflare()],
  run: {
    tasks: {
      // The Worker imports src/generated/registry.ts, so every command that reads the source
      // generates it first. Nothing is cached: the registry lives outside this workspace, where
      // Vite Task cannot track it, and the other tasks are what CI must actually run.
      registry: { command: "node scripts/build-registry.ts", cache: false },
      check: { command: "vp check", dependsOn: ["registry"], cache: false },
      test: { command: "vp test run", dependsOn: ["registry"], cache: false },
      build: { command: "vp build", dependsOn: ["registry"], cache: false },
      dev: { command: "vp dev", dependsOn: ["registry"], cache: false },
      // wrangler deploy uploads whatever dist/ holds, so it always follows a fresh build.
      deploy: { command: "wrangler deploy", dependsOn: ["build"], cache: false },
      "migrate:local": { command: "wrangler d1 migrations apply DB --local", cache: false },
      "catalogue:import": { command: "node scripts/import-catalogue.ts", cache: false },
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
  },
  fmt: {
    printWidth: 120,
    ignorePatterns: ["src/generated/**", "test/fixtures/**"],
  },
  lint: {
    ignorePatterns: ["src/generated/**", "dist/**"],
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: { "vite-plus/prefer-vite-plus-imports": "error" },
    options: { typeAware: true, typeCheck: true },
  },
});
