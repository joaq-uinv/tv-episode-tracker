import { describe, expect, it } from 'vitest';
import { signedInUser } from './fixtures';
import { client } from './http';

interface Me {
  displayName: string;
  timeZone: string;
  quietStart: string;
  quietEnd: string;
  digestEnabled: boolean;
}

async function signedIn(name = 'U') {
  const { cookie } = await signedInUser(name);
  const c = client();
  c.cookie = cookie;
  return c;
}

const patch = (c: ReturnType<typeof client>, body: unknown) =>
  c.call('/me/settings', { method: 'PATCH', body });

describe('settings', () => {
  it('starts from the defaults', async () => {
    const c = await signedIn();
    const me = await (await c.call('/me')).json<Me>();
    expect(me).toMatchObject({
      timeZone: 'America/Argentina/Buenos_Aires',
      quietStart: '00:00',
      quietEnd: '08:00',
      digestEnabled: true,
    });
  });

  it('updates only the given fields and answers the profile', async () => {
    const c = await signedIn();
    const res = await patch(c, { quietStart: '23:30', digestEnabled: false });
    expect(res.status).toBe(200);
    expect(await res.json<Me>()).toMatchObject({
      quietStart: '23:30',
      quietEnd: '08:00',
      digestEnabled: false,
      timeZone: 'America/Argentina/Buenos_Aires',
    });
    const after = await patch(c, { timeZone: 'Europe/Madrid', displayName: '  Ana ' });
    expect(await after.json<Me>()).toMatchObject({
      timeZone: 'Europe/Madrid',
      displayName: 'Ana',
      quietStart: '23:30',
      digestEnabled: false,
    });
  });

  it('stores time zones in their canonical spelling', async () => {
    const c = await signedIn();
    const res = await patch(c, { timeZone: 'utc' });
    expect(res.status).toBe(200);
    expect((await res.json<Me>()).timeZone).toBe('UTC');
  });

  it.each([
    {},
    { quietStart: '24:00' },
    { quietEnd: '8:00' },
    { timeZone: 'Mars/Olympus' },
    { digestEnabled: 'no' },
    { displayName: '   ' },
    { locale: 'en-US' },
    { channels: ['telegram'] },
    { quietStart: null },
  ])('refuses %j', async (body) => {
    const c = await signedIn();
    expect((await patch(c, body)).status).toBe(400);
    const me = await (await c.call('/me')).json<Me>();
    expect(me.quietStart).toBe('00:00');
  });

  it('needs a session and a same-origin request', async () => {
    expect((await patch(client(), { digestEnabled: false })).status).toBe(401);
    const c = await signedIn();
    const res = await c.call('/me/settings', {
      method: 'PATCH',
      body: { digestEnabled: false },
      origin: 'https://evil.example',
    });
    expect(res.status).toBe(403);
  });

  it('changes only the caller’s own settings', async () => {
    const a = await signedIn('A');
    const b = await signedIn('B');
    await patch(a, { quietStart: '22:00', digestEnabled: false });
    expect(await (await b.call('/me')).json<Me>()).toMatchObject({
      quietStart: '00:00',
      digestEnabled: true,
    });
  });
});
