/** Bindings and variables, as configured in wrangler.toml and set by the deploy workflow. */
export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** Revalidated HTTP cache; see cache.ts. Never read without the origin confirming it. */
  CACHE: KVNamespace;

  CF_ACCESS_TEAM_DOMAIN: string;
  CF_ACCESS_AUD: string;
  ALLOWED_EMAILS: string;
  /** The GitHub account whose repositories the Actions page shows (all of them). */
  GITHUB_OWNER: string;

  // Secrets. Each integration answers 503 with a setup hint while its one is missing.
  ARGOCD_TOKEN?: string;
  PVE_TOKENS?: string;
  GITHUB_TOKEN?: string;
  /** A UniFi OS API key (X-API-KEY) for the UDM's Network application. */
  UNIFI_API_KEY?: string;
  /** A Gitea access token (an admin's, so every repository is visible). */
  GITEA_TOKEN?: string;
  /** An Uptime Kuma login token (the JWT its web UI keeps), for Kuma's Socket.IO API. */
  KUMA_TOKEN?: string;
  /** Pi-hole app passwords, JSON keyed by target id ({"dns7": "..."}), for each Pi-hole's own API. */
  PIHOLE_PASSWORDS?: string;
  /** hdctl's Web Push (VAPID) keypair, base64url: the raw P-256 public key and the private key's JWK `d`. Generated once by the deploy (scripts/ensure-vapid-keys.mjs), not from Vault. */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  /** The VAPID `sub` claim push services can contact: an https URL (no email in git). */
  VAPID_SUBJECT?: string;
  /**
   * Workers AI ([ai] in wrangler.toml), for alert triage (notify/triage.ts).
   * Typed loosely: only run() is used, with a model slug and chat messages.
   */
  AI?: { run(model: string, input: Record<string, unknown>): Promise<unknown> };
  /** The Durable Object that holds the one live connection to Uptime Kuma. */
  KUMA_LIVE: DurableObjectNamespace;

  /** Identifies the deployed build (the git SHA); the client reloads when it changes. */
  BUILD_ID?: string;

  /** Local `wrangler dev` only: skips Access, and only for requests to localhost. */
  DEV_MODE?: string;

  // The Workers VPC Service bindings, one per target in infra/targets.json
  // (PVE, VAULT1, HARBOR, ...). Looked up by name through bindingFor().
  [binding: string]: unknown;
}

/** Who is calling, from the verified Access JWT. */
export interface Identity {
  email: string;
}

export type AppEnv = { Bindings: Env; Variables: { identity: Identity } };

/** What an integration needs per request: bindings, and a way to finish work after the response. */
export interface Runtime {
  env: Env;
  waitUntil: (p: Promise<unknown>) => void;
}
