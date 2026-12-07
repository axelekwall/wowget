import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { codexDone, isCodex, lastRequestAt, parseCodexState } from "./codex-review.ts";

const HEAD = "ac26aa9305b6c59638c5e02ac2d488f0dfa8fb49";

function summary(code: object, security: object): string {
  return [
    "<!-- codex-pull-request-review-summary -->",
    `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: code, security_review: security })} -->`,
    "## Codex Review Summary",
  ].join("\n");
}

describe("parseCodexState", () => {
  test("reads the reviewed commit and status of both reviews", () => {
    const body = summary(
      { commit_sha: HEAD, has_any_findings: true, has_unresolved_findings: true, status: "completed" },
      { commit_sha: HEAD, has_any_findings: null, has_unresolved_findings: null, status: "completed" },
    );
    assert.deepEqual(parseCodexState(body), {
      code: { commitSha: HEAD, status: "completed", hasUnresolvedFindings: true },
      security: { commitSha: HEAD, status: "completed", hasUnresolvedFindings: null },
    });
  });

  test("returns null without the marker or with broken JSON", () => {
    assert.equal(parseCodexState("Here are some automated review suggestions."), null);
    assert.equal(parseCodexState("<!-- codex-review-state:v1 {nope} -->"), null);
  });
});

describe("codexDone", () => {
  const done = { commit_sha: HEAD, status: "completed" };

  test("needs both reviews settled on the head commit", () => {
    assert.equal(codexDone(parseCodexState(summary(done, done)), HEAD), true);
    assert.equal(codexDone(parseCodexState(summary(done, { commit_sha: HEAD, status: "in_progress" })), HEAD), false);
    assert.equal(codexDone(parseCodexState(summary(done, done)), "0000000"), false);
    assert.equal(codexDone(null, HEAD), false);
  });

  test("does not wait for a security review Codex does not report", () => {
    assert.equal(codexDone(parseCodexState(summary(done, { status: null })), HEAD), true);
  });
});

test("lastRequestAt finds the latest review request", () => {
  const comments = [
    { body: "@codex review", createdAt: "2026-11-05T09:00:00Z" },
    { body: "Fixed in abc1234.", createdAt: "2026-11-05T09:10:00Z" },
    { body: "@codex security review please", createdAt: "2026-11-05T09:20:00Z" },
    { body: "mentions @codex reviewers", createdAt: "2026-11-05T09:30:00Z" },
  ];
  assert.equal(lastRequestAt(comments), "2026-11-05T09:20:00Z");
  assert.equal(lastRequestAt([]), "");
});

test("isCodex matches the connector with or without the bot suffix", () => {
  assert.equal(isCodex("chatgpt-codex-connector[bot]"), true);
  assert.equal(isCodex("chatgpt-codex-connector"), true);
  assert.equal(isCodex("axelekwall"), false);
  assert.equal(isCodex(undefined), false);
});
