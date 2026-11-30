import { cloudflare } from "@cloudflare/vite-plugin";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { join } from "node:path";
import { defineConfig } from "vite-plus";

export default defineConfig({
  // Tests run the Worker through the Vitest integration; dev and build use the Vite plugin.
  plugins: process.env.VITEST
    ? [
        cloudflareTest(async () => ({
          config: true,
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
      // cf build and cf deploy run `vp build` themselves; deploy always uploads a fresh build.
      build: { command: "cf build", dependsOn: ["registry"], cache: false },
      dev: { command: "cf dev", dependsOn: ["registry"], cache: false },
      deploy: { command: "cf deploy", dependsOn: ["registry"], cache: false },
      // Deploys the build deploy:check checked, so CI uploads exactly what it tested.
      "deploy:prebuilt": { command: "cf deploy --prebuilt --mode production", cache: false },
      "deploy:check": {
        command: "cf deploy --prebuilt --mode production --dry-run",
        dependsOn: ["build"],
        cache: false,
      },
      "migrate:local": { command: "node scripts/migrate.ts --local", cache: false },
      "migrate:remote": { command: "node scripts/migrate.ts --remote", cache: false },
      "catalogue:import": { command: "node scripts/import-catalogue.ts", cache: false },
      // Arguments after the task name are passed on, e.g. `vp run registry:check --only Questie`.
      "registry:check": { command: "node scripts/check-registry.ts", cache: false },
      "registry:suggest": { command: "node scripts/suggest-registry.ts", cache: false },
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
    ignorePatterns: ["src/generated/**", ".cloudflare/**"],
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: { "vite-plus/prefer-vite-plus-imports": "error" },
    options: { typeAware: true, typeCheck: true },
  },
});
