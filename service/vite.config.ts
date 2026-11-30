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
      // Nothing is cached: these are what CI must actually run.
      check: { command: "vp check", cache: false },
      test: { command: "vp test run", cache: false },
      // cf build and cf deploy run `vp build` themselves; deploy always uploads a fresh build.
      build: { command: "cf build", cache: false },
      dev: { command: "cf dev", cache: false },
      deploy: { command: "cf deploy", cache: false },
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
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
  },
  fmt: {
    printWidth: 120,
    ignorePatterns: ["test/fixtures/**"],
  },
  lint: {
    ignorePatterns: [".cloudflare/**"],
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: { "vite-plus/prefer-vite-plus-imports": "error" },
    options: { typeAware: true, typeCheck: true },
  },
});
