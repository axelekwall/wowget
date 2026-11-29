import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, test } from "vite-plus/test";
import { stagingStatements } from "../src/catalogue/import.ts";
import { projectCatalog } from "../src/search/wowi-catalog.ts";

// The stage step downloads from WoWInterface, so its result is mocked and its rows are staged
// here; the Workflow then applies them under its instance id.
test("the import Workflow applies what its stage step staged", async () => {
  const id = "workflow-import";
  const entries = projectCatalog([{ UID: "31", UIName: "Staged Addon", UIDir: ["Staged"] }]);
  await env.DB.batch(
    stagingStatements(id, { changed: entries, removed: [] }, 1, "2026-11-21T00:00:00Z").map((s) => env.DB.prepare(s)),
  );
  const staged = { importId: id, entries: 1, changed: 1, removed: 0 };

  await using instance = await introspectWorkflowInstance(env.CATALOGUE_IMPORT, id);
  await instance.modify(async (m) => {
    await m.mockStepResult({ name: "stage changes" }, staged);
  });
  await env.CATALOGUE_IMPORT.create({ id });
  await instance.waitForStatus("complete");

  expect(await instance.getOutput()).toEqual(staged);
  const row = await env.DB.prepare("SELECT name FROM catalogue WHERE id = 31").first<{
    name: string;
  }>();
  expect(row?.name).toBe("Staged Addon");
});
