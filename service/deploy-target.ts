/** The Cloudflare account, D1 database and custom domain the Worker deploys to. */
export interface DeployTarget {
  accountId: string;
  databaseId: string;
  domain: string;
}

/** Upstream's, so local cf commands work without any variables set. Ids, not secrets. */
export const upstreamTarget: DeployTarget = {
  accountId: "dc81c09d23d92dc2320122dd5ef64c08",
  databaseId: "3a6adba9-16e3-419b-a3c4-c78f6882ac6b",
  domain: "wowget.axelekwall.se",
};

/**
 * The deploy target from the environment, each value falling back to upstream's. A fork sets them
 * when it builds as well as when it deploys: `cf build` saves the account id into the build output,
 * and `cf deploy --prebuilt` refuses a CLOUDFLARE_ACCOUNT_ID that differs from it. Empty values,
 * which CI passes for unset variables and secrets, count as unset.
 */
export function deployTarget(env: Record<string, string | undefined>): DeployTarget {
  return {
    accountId: env.CLOUDFLARE_ACCOUNT_ID || upstreamTarget.accountId,
    databaseId: env.WOWGET_D1_DATABASE_ID || upstreamTarget.databaseId,
    domain: env.WOWGET_DOMAIN || upstreamTarget.domain,
  };
}
