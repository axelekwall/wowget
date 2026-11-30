import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { bumpFor, lintHeader, nextVersion, parseHeader } from "./release-version.ts";

describe("parseHeader", () => {
  test("reads type, scope and the breaking marker", () => {
    assert.deepEqual(parseHeader("feat(search)!: drop the old flag"), {
      type: "feat",
      scope: "search",
      breaking: true,
      description: "drop the old flag",
    });
    assert.deepEqual(parseHeader("fix: handle 404 (#12)"), { type: "fix", breaking: false, description: "handle 404 (#12)" });
  });

  test("rejects headers without a type and a description", () => {
    assert.equal(parseHeader("Merge pull request #3 from axelekwall/feat/x"), undefined);
    assert.equal(parseHeader("feat:no space"), undefined);
    assert.equal(parseHeader("Feat: capitalised type"), undefined);
  });
});

describe("lintHeader", () => {
  test("accepts known types and explains unknown ones", () => {
    assert.equal(lintHeader("docs: specify search"), undefined);
    assert.ok(lintHeader("feature: add search").includes('"feature" is not one of the commit types'));
    assert.ok(lintHeader("Add search").includes("is not a Conventional Commit header"));
  });
});

describe("bumpFor", () => {
  test("takes the largest bump across the commits", () => {
    assert.equal(bumpFor(["docs: x", "ci: y"]), undefined);
    assert.equal(bumpFor(["docs: x", "fix: y"]), "patch");
    assert.equal(bumpFor(["perf: x", "feat: y", "fix: z"]), "minor");
    assert.equal(bumpFor(["fix: x", "refactor!: y"]), "major");
  });

  test("counts a BREAKING CHANGE footer, also inside a squash body", () => {
    const squash = "feat: new manifest format (#20)\n\n* feat: read v2\n\nBREAKING CHANGE: v1 manifests are rejected";
    assert.equal(bumpFor([squash]), "major");
    assert.equal(bumpFor(["fix: x\n\nmentions a breaking change: in prose"]), "patch");
  });
});

describe("nextVersion", () => {
  test("bumps by semver, with a breaking change before 1.0 releasing 1.0.0", () => {
    assert.equal(nextVersion("0.3.0", "patch"), "0.3.1");
    assert.equal(nextVersion("0.3.4", "minor"), "0.4.0");
    assert.equal(nextVersion("0.9.1", "major"), "1.0.0");
    assert.equal(nextVersion("1.2.3", "major"), "2.0.0");
  });
});
