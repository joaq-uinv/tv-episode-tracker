/** Bindings and secrets available to the Worker (see wrangler.toml). */
export interface Env {
  DB: D1Database;
  /**
   * One-time secret that authorises registering the very first passkey
   * (spec FR-1). Set with `wrangler secret put BOOTSTRAP_TOKEN` before the
   * first sign-in; it stops working once the Owner exists.
   */
  BOOTSTRAP_TOKEN?: string;
}
