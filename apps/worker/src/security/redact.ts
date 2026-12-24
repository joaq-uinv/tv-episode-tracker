const MAX_ERROR_LENGTH = 500;

/** The string values of the Worker's env (secrets and vars), to redact. */
export function envSecrets(env: object): string[] {
  return Object.values(env).filter((v): v is string => typeof v === 'string');
}

/**
 * An error message safe to store in `job_state` or to log, best effort: root cause first
 * (Drizzle wraps a failed query around it), without Drizzle's bound
 * parameters, without the given secrets, bot tokens, bearer tokens, URL query
 * values or Healthchecks ping ids, at most 500 characters.
 */
export function describeError(error: unknown, secrets: string[] = []): string {
  const chain: string[] = [];
  for (let e: unknown = error; e !== undefined && e !== null && chain.length < 10;) {
    const text =
      e instanceof Error
        ? `${e.name}: ${e.message}`
        : typeof e === 'string'
          ? e
          : 'non-Error thrown';
    chain.unshift(text.replace(/\n?params:[\s\S]*$/, ''));
    e = e instanceof Error ? e.cause : undefined;
  }
  let text = chain.join(' <- ');
  for (const secret of secrets) {
    if (secret.length >= 8) text = text.split(secret).join('<redacted>');
  }
  return text
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<redacted>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/([?&][\w.-]+=)[^&\s#]+/g, '$1<redacted>')
    .replace(/(hc-ping\.com\/)\S+/g, '$1<redacted>')
    .slice(0, MAX_ERROR_LENGTH);
}

/**
 * For console logs: `describeError` plus the stack's own frames (file and
 * line, for debugging), never the stack's header, which repeats the message
 * with Drizzle's bound parameters.
 */
export function describeForLog(error: unknown, secrets: string[] = []): string {
  const frames =
    error instanceof Error && typeof error.stack === 'string'
      ? error.stack
          .split('\n')
          .filter((line) => /^\s+at /.test(line))
          .slice(0, 10)
      : [];
  return [describeError(error, secrets), ...frames].join('\n');
}
