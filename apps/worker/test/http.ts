import { exports } from 'cloudflare:workers';

export const ORIGIN = 'https://example.com';

export interface Call {
  method?: string;
  body?: unknown;
  cookie?: string | undefined;
  /** Defaults to the API's own origin; null sends no Origin header. */
  origin?: string | null;
  ip?: string;
}

/** A client with its own IP, so rate-limit buckets do not leak between tests. */
export function client(ip = `10.${rand()}.${rand()}.${rand()}`) {
  let cookie: string | undefined;
  async function call(path: string, init: Call = {}) {
    const headers = new Headers({ 'CF-Connecting-IP': init.ip ?? ip });
    const origin = init.origin === undefined ? ORIGIN : init.origin;
    if (origin) headers.set('Origin', origin);
    const sendCookie = init.cookie === undefined ? cookie : init.cookie;
    if (sendCookie) headers.set('Cookie', sendCookie);
    if (init.body !== undefined) headers.set('Content-Type', 'application/json');
    const res = await exports.default.fetch(`${ORIGIN}/api${path}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers,
      // A redirect (the Trakt callback) is returned as is, not followed.
      redirect: 'manual',
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const set = res.headers.get('Set-Cookie');
    if (set) {
      const [pair] = set.split(';');
      cookie = pair!.endsWith('=') ? undefined : pair;
    }
    return res;
  }
  return {
    call,
    get cookie() {
      return cookie;
    },
    set cookie(value: string | undefined) {
      cookie = value;
    },
  };
}

function rand(): number {
  return Math.floor(Math.random() * 250) + 1;
}
