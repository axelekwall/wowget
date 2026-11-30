export interface Env {
  DB: D1Database;
  /** Imports the WoWInterface catalogue; scheduled in cloudflare.config.ts. */
  CATALOGUE_IMPORT: Workflow;
  /** Checks registry entries against their sources; scheduled in cloudflare.config.ts. */
  REGISTRY_CHECK: Workflow<{ entryIds?: number[] }>;
  RESOLVE_LIMITER: RateLimit;
  SEARCH_LIMITER: RateLimit;
  /** Applies on top of SEARCH_LIMITER to searches with github=1. */
  GITHUB_SEARCH_LIMITER: RateLimit;
  /** Read-only token for public GitHub data; requests go unauthenticated without it. */
  GITHUB_TOKEN?: string;
  /** Salt for the daily IP hash that keys rate limits. */
  IP_HASH_SALT?: string;
  /** Signs in to the admin pages; /admin is refused without it. */
  ADMIN_KEY?: string;
  /** Lets the release workflow call /admin/api/version; the API is refused without it. */
  RELEASE_KEY?: string;
  /** Limits admin sign-in attempts per IP hash. */
  LOGIN_LIMITER: RateLimit;
}
