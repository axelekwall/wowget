import { bindings, defineConfig, exports } from "cf/config"

import { deployTarget } from "./deploy-target.ts"

// Upstream's account, database and domain unless the environment names a fork's.
const target = deployTarget(process.env)

export default defineConfig({
  // The account wowget deploys to, so that a login with access to several accounts needs no
  // CLOUDFLARE_ACCOUNT_ID.
  accountId: target.accountId,
  worker: {
    name: "wowget",
    compatibilityDate: "2026-11-10",
    entrypoint: "src/index.ts",
    observability: {
      enabled: true,
    },
    // One origin: the API under /v1 and, from phase 3, the web pages and /admin. Only the custom
    // domain serves the Worker, so neither workers.dev nor preview URLs expose it.
    domains: [target.domain, ...target.legacyDomains],
    workersDev: false,
    previewUrls: false,
    env: {
      // Migrations live in ./migrations, one folder each; scripts/migrate.ts applies them.
      DB: bindings.d1({
        name: "wowget",
        id: target.databaseId,
      }),
      CATALOGUE_IMPORT: bindings.workflow({
        name: "wowget-catalogue-import",
        worker: "wowget",
        exportName: "CatalogueImport",
      }),
      REGISTRY_CHECK: bindings.workflow({
        name: "wowget-registry-check",
        worker: "wowget",
        exportName: "RegistryCheck",
      }),
      RESOLVE_LIMITER: bindings.rateLimit({
        namespace: "1001",
        simple: {
          limit: 20,
          period: 60,
        },
      }),
      SEARCH_LIMITER: bindings.rateLimit({
        namespace: "1002",
        simple: {
          limit: 30,
          period: 60,
        },
      }),
      // GitHub allows the service token 30 searches a minute; one address must not take them all.
      GITHUB_SEARCH_LIMITER: bindings.rateLimit({
        namespace: "1003",
        simple: {
          limit: 10,
          period: 60,
        },
      }),
      // Admin sign-in attempts, per IP hash.
      LOGIN_LIMITER: bindings.rateLimit({
        namespace: "1004",
        simple: {
          limit: 5,
          period: 60,
        },
      }),
    },
    exports: {
      CatalogueImport: exports.workflow({
        name: "wowget-catalogue-import",
        concurrency: {
          limit: 1,
        },
        schedules: ["30 5 * * *"],
      }),
      // One daily run over every entry, and admin re-checks of single entries beside it.
      RegistryCheck: exports.workflow({
        name: "wowget-registry-check",
        concurrency: {
          limit: 3,
        },
        schedules: ["0 6 * * *"],
      }),
    },
  },
})
