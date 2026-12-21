/** How long a ping may take before it is given up. */
export const PING_TIMEOUT_MS = 10_000;

/**
 * What a finished tick reports (spec FR-70): nothing if it found the lock
 * taken or lost it (the tick holding it reports), a failure if a step has
 * now failed too often in a row (FR-71), else a plain ping.
 */
export function tickHealth(result: {
  locked: boolean;
  lostLock: boolean;
  alerting: string[];
}): 'none' | 'ok' | 'fail' {
  if (result.locked || result.lostLock) return 'none';
  return result.alerting.length > 0 ? 'fail' : 'ok';
}

/**
 * Pings the Healthchecks.io check (spec FR-70): its ping URL after a tick,
 * or `<url>/fail` when a step has failed too often in a row (FR-71), so the
 * Owner is emailed even when Telegram is what broke. Best effort: a failed
 * ping is logged without the URL (its id lets anyone ping the check) and
 * never fails the tick; if pings stop, Healthchecks emails the Owner.
 */
export async function pingHealthcheck(
  url: string | undefined,
  failed: boolean,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (!url) return;
  let parsed: URL | undefined;
  try {
    parsed = new URL(url.trim());
  } catch {
    parsed = undefined;
  }
  const raw = url.trim();
  if (
    parsed?.protocol !== 'https:' ||
    raw.includes('?') ||
    raw.includes('#') ||
    parsed.username ||
    parsed.password
  ) {
    console.error('healthchecks: HEALTHCHECK_URL must be an https URL with no query or login');
    return;
  }
  // Origin and path only, so `/fail` always ends the path.
  const base = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  const target = `${base}${failed ? '/fail' : ''}`;
  try {
    const res = await fetcher(target, {
      method: 'POST',
      signal: AbortSignal.timeout(PING_TIMEOUT_MS),
    });
    if (!res.ok) console.warn(JSON.stringify({ healthchecks: 'ping refused', status: res.status }));
  } catch (error) {
    const name = error instanceof Error ? error.name : 'non-Error thrown';
    console.warn(JSON.stringify({ healthchecks: 'ping failed', error: name }));
  }
}
