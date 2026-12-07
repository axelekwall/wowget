/** The Cloudflare account, D1 database and custom domains the Worker deploys to. */
export interface DeployTarget {
  accountId: string
  databaseId: string
  domain: string
  /** Earlier domains that still serve the Worker, for clients and installers that know only them. */
  legacyDomains: string[]
}

/** Upstream's, so local cf commands work without any variables set. Ids, not secrets. */
export const upstreamTarget: DeployTarget = {
  accountId: "dc81c09d23d92dc2320122dd5ef64c08",
  databaseId: "3a6adba9-16e3-419b-a3c4-c78f6882ac6b",
  domain: "wowget.aews.dev",
  legacyDomains: ["wowget.oaew.dev", "wowget.axelekwall.se"],
}

/**
 * The deploy target from the environment, each value falling back to upstream's. A fork sets them
 * when it builds as well as when it deploys: `cf build` saves the account id into the build output,
 * and `cf deploy --prebuilt` refuses a CLOUDFLARE_ACCOUNT_ID that differs from it. Empty values,
 * which CI passes for unset variables and secrets, count as unset. Another account needs its own
 * database and domain too, or commands would ask it for upstream's. Upstream's legacy domains
 * follow only upstream's domain: they are names on upstream's zones.
 */
export function deployTarget(env: Record<string, string | undefined>): DeployTarget {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID || upstreamTarget.accountId
  if (accountId !== upstreamTarget.accountId) {
    const missing = ["WOWGET_D1_DATABASE_ID", "WOWGET_DOMAIN"].filter((name) => !env[name])
    if (missing.length > 0) {
      throw new Error(
        `CLOUDFLARE_ACCOUNT_ID names another account than upstream's; set ${missing.join(" and ")} too.`,
      )
    }
  }
  const domain = env.WOWGET_DOMAIN || upstreamTarget.domain
  return {
    accountId,
    databaseId: env.WOWGET_D1_DATABASE_ID || upstreamTarget.databaseId,
    domain,
    legacyDomains: domain === upstreamTarget.domain ? upstreamTarget.legacyDomains : [],
  }
}
