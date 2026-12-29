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
  return redact(chain.join(' <- '), secrets).slice(0, MAX_ERROR_LENGTH);
}

/** Strips the given secrets, bot and bearer tokens, URL query values and ping ids. */
function redact(input: string, secrets: string[]): string {
  let text = input;
  for (const secret of secrets) {
    if (secret.length >= 8) text = text.split(secret).join('<redacted>');
  }
  return text
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<redacted>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/([?&][\w.-]+=)[^&\s#]+/g, '$1<redacted>')
    .replace(/(hc-ping\.com\/)\S+/g, '$1<redacted>');
}

/** A V8 frame: "    at fn (file:line:col)" or "    at file:line:col". */
const FRAME = /^\s+at \S.{0,200}:\d+:\d+\)?$/;
const MAX_FRAMES = 12;

/**
 * An error's own stack frames, taken only after its message in the stack
 * (a message line that looks like a frame, e.g. from a bound parameter, is
 * never one of them); none when the stack does not start with a one-line
 * "<name>: " and the message (the name may be the one at construction, as
 * for a subclass that sets its own afterwards).
 */
function framesOf(e: Error): string[] {
  const stack = typeof e.stack === 'string' ? e.stack : '';
  const at = e.message ? stack.indexOf(`: ${e.message}`) : stack.indexOf('\n');
  if (at < 0 || stack.slice(0, at).includes('\n')) return [];
  const start = e.message ? at + 2 + e.message.length : at;
  return stack
    .slice(start)
    .split('\n')
    .filter((line) => FRAME.test(line));
}

/**
 * For console logs: `describeError` plus stack frames (file and line, for
 * debugging): the root cause's first, where a bug usually is, then the outer
 * error's. Never a stack's header, which repeats the message with Drizzle's
 * bound parameters; frames get the same redaction and a cap.
 */
export function describeForLog(error: unknown, secrets: string[] = []): string {
  let root: unknown = error;
  for (let depth = 0; root instanceof Error && root.cause instanceof Error && depth < 10; depth++) {
    root = root.cause;
  }
  const frames = [
    ...(root instanceof Error ? framesOf(root) : []),
    ...(root !== error && error instanceof Error ? framesOf(error) : []),
  ].slice(0, MAX_FRAMES);
  return [describeError(error, secrets), ...frames.map((f) => redact(f, secrets))].join('\n');
}
