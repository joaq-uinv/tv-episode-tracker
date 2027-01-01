/** Bindings and secrets available to the Worker (see wrangler.toml). */
export interface Env {
  DB: D1Database;
  /**
   * One-time secret that authorises registering the very first passkey
   * (spec FR-1). Set with `wrangler secret put BOOTSTRAP_TOKEN` before the
   * first sign-in; it stops working once the Owner exists.
   */
  BOOTSTRAP_TOKEN?: string;
  /**
   * The app's canonical origin, e.g. https://episodios.example.com. When set,
   * passkeys are bound to its hostname and state-changing requests must come
   * from it, so the same Worker reached through another hostname (such as
   * *.workers.dev) cannot register or use passkeys for a different RP id.
   * Unset (tests, local dev): the request's own origin.
   */
  APP_ORIGIN?: string;
  /** Bot token from @BotFather (Wrangler secret). Unset: the bot is off. */
  TELEGRAM_BOT_TOKEN?: string;
  /**
   * Shared with Telegram through setWebhook's secret_token; every webhook
   * request must carry it in X-Telegram-Bot-Api-Secret-Token. Also the key
   * that signs callback buttons. Wrangler secret, at least 32 characters.
   */
  TELEGRAM_WEBHOOK_SECRET?: string;
  /**
   * The Healthchecks.io check's ping URL (Wrangler secret: its id lets
   * anyone ping the check). Unset: no pings (spec FR-70).
   */
  HEALTHCHECK_URL?: string;
  /**
   * The Trakt API app's Client ID (ADR 0007). Public (it is in every
   * authorize URL), kept as a Wrangler secret for uniformity. There is no
   * Client Secret: sign-in uses PKCE. Unset: Trakt is off.
   */
  TRAKT_CLIENT_ID?: string;
  /**
   * Key material for the AES-GCM encryption of Trakt tokens and PKCE
   * verifiers (spec FR-60): a random value of 32+ characters, generated per
   * environment and never shared. Unset or shorter: Trakt is off. Changing
   * it makes stored tokens unreadable, so the User links again.
   */
  TOKEN_ENCRYPTION_KEY?: string;
}
