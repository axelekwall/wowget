import { zipSync } from "fflate";
import { describe, expect, test } from "vite-plus/test";
import { CachedHttp } from "../src/http.ts";
import { parseRegistryText } from "../src/registry-check/check.ts";
import {
  addonsSection,
  entryText,
  parseSuggestionLines,
  reportMarkdown,
  sourceKey,
  suggestEntries,
} from "../src/registry-check/suggest.ts";
import { fakeFetch, json } from "./helpers/fetch.ts";

// What GitHub renders for the issue form: a heading per field, the text field fenced.
const BODY = [
  "### Addons",
  "",
  "```text",
  "wowi:42",
  "github:Questie/Questie My Questie",
  "",
  "# a comment",
  "wowi:43 Bar Addon",
  "```",
  "",
  "### Notes",
  "",
  "_No response_",
].join("\n");

describe("suggestion lines", () => {
  test("reads the addons section of an issue form body", () => {
    expect(parseSuggestionLines(addonsSection(BODY))).toEqual([
      { source: "wowi:42" },
      { source: "github:Questie/Questie", name: "My Questie" },
      { source: "wowi:43", name: "Bar Addon" },
    ]);
  });

  test("uses the whole body when it has no addons heading", () => {
    expect(parseSuggestionLines(addonsSection("wowi:42 Foo\n"))).toEqual([{ source: "wowi:42", name: "Foo" }]);
  });

  test("GitHub sources compare case-insensitively", () => {
    expect(sourceKey("github:Questie/Questie")).toBe(sourceKey("github:questie/QUESTIE"));
    expect(sourceKey("wowi:42")).toBe("wowi:42");
  });
});

describe("suggestEntries", () => {
  const REGISTRY = [
    "# header comment",
    "",
    "[[addon]]",
    'name = "Questie"',
    'source = "github:Questie/Questie"',
    'flavors = ["classic"]',
    'folders = ["Questie"]',
    "",
  ].join("\n");

  function details(id: number, name: string) {
    return json([
      { UID: id, UIName: name, UIFileName: `${name}-1.0.zip`, UIVersion: "1.0", UIDownload: `https://dl/${id}` },
    ]);
  }
  const zip = (folder: string, iface: string) =>
    zipSync({ [`${folder}/${folder}.toc`]: new TextEncoder().encode(`## Interface: ${iface}\n## Title: ${folder}\n`) });

  function run(body: string) {
    const fake = fakeFetch({
      "https://api.mmoui.com/v3/game/WOW/filedetails/42.json": () => details(42, "Foo"),
      "https://dl/42": () => new Response(zip("Foo", "11507")),
      // Interface 99999 matches no flavor, so this one installs nowhere.
      "https://api.mmoui.com/v3/game/WOW/filedetails/43.json": () => details(43, "Bar"),
      "https://dl/43": () => new Response(zip("Bar", "99999")),
      // A second addon whose default name clashes with Questie.
      "https://api.mmoui.com/v3/game/WOW/filedetails/44.json": () => details(44, "Questie"),
      "https://dl/44": () => new Response(zip("QuestieTwo", "11507")),
    });
    return suggestEntries(REGISTRY, body, {
      http: new CachedHttp({ fetch: fake.fetch, maxAgeMs: Infinity }),
      fetch: fake.fetch,
    });
  }

  test("appends entries that install and reports the rest", async () => {
    const outcome = await run(
      ["wowi:42", "github:questie/questie", "url:https://x/y.zip", "wowi:42 Again", "wowi:43", "wowi:44", "nope"].join(
        "\n",
      ),
    );
    expect(outcome.added).toEqual([{ name: "Foo", source: "wowi:42", flavors: ["classic"], folders: ["Foo"] }]);
    expect(outcome.rejected.map((r) => [r.source, r.reason.split(" (")[0]])).toEqual([
      ["github:questie/questie", "already in the registry as Questie"],
      ["url:https://x/y.zip", "url: sources are not allowed in the registry"],
      ["wowi:42", "listed twice in the issue"],
      ["nope", expect.stringContaining("Unknown source")],
      ["wowi:43", "installs on no flavor"],
      ["wowi:44", '"questie" is already used by Questie'],
    ]);
    // Only appended: the original file is a prefix and the result is a valid registry.
    expect(outcome.text.startsWith(REGISTRY)).toBe(true);
    expect(outcome.text.endsWith(`\n\n${entryText(outcome.added[0]!)}\n`)).toBe(true);
    expect(parseRegistryText(outcome.text, { strict: true }).problems).toEqual([]);
    expect(outcome.rateLimited).toBe(false);
  });

  test("the report neutralises mentions and backticks from the issue", () => {
    const report = reportMarkdown({
      text: "",
      added: [],
      rejected: [{ source: "x`y", name: "@someone", reason: "bad" }],
      rateLimited: false,
    });
    expect(report).toContain("x'y");
    expect(report).not.toContain("@someone");
  });
});
