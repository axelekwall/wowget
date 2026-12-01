import { describe, expect, test } from "vite-plus/test";
import { deployTarget, upstreamTarget } from "../deploy-target.ts";

describe("deployTarget", () => {
  test("falls back to upstream's account, database and domain", () => {
    expect(deployTarget({})).toEqual(upstreamTarget);
  });

  test("treats empty values as unset", () => {
    expect(deployTarget({ CLOUDFLARE_ACCOUNT_ID: "", WOWGET_D1_DATABASE_ID: "", WOWGET_DOMAIN: "" })).toEqual(
      upstreamTarget,
    );
  });

  test("takes a fork's values from the environment", () => {
    expect(
      deployTarget({
        CLOUDFLARE_ACCOUNT_ID: "fork-account",
        WOWGET_D1_DATABASE_ID: "fork-db",
        WOWGET_DOMAIN: "wowget.example.com",
      }),
    ).toEqual({
      accountId: "fork-account",
      databaseId: "fork-db",
      domain: "wowget.example.com",
      legacyDomains: [],
    });
  });

  test("refuses another account with upstream's database or domain", () => {
    expect(() => deployTarget({ CLOUDFLARE_ACCOUNT_ID: "fork-account", WOWGET_DOMAIN: "wowget.example.com" })).toThrow(
      /WOWGET_D1_DATABASE_ID/,
    );
  });
});
