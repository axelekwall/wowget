import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "wowget",
    compatibilityDate: "2026-11-10",
    entrypoint: "src/index.ts",
    observability: {
      enabled: true,
    },
    env: {
      // Replace with the id `cf d1 create` prints before the first deployment. Migrations
      // live in ./migrations, the default of `cf d1 migrations apply`.
      DB: bindings.d1({
        name: "wowget",
        id: "00000000-0000-4000-8000-000000000000",
      }),
      CATALOGUE_IMPORT: bindings.workflow({
        name: "wowget-catalogue-import",
        worker: "wowget",
        exportName: "CatalogueImport",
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
    },
    exports: {
      CatalogueImport: exports.workflow({
        name: "wowget-catalogue-import",
        concurrency: {
          limit: 1,
        },
        schedules: ["30 5 * * *"],
      }),
    },
  },
});
