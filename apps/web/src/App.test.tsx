import { onlineManager } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BacklogShow, ShowDetail } from './api/types';
import { ME, renderApp, type Call } from './test/harness';

afterEach(() => vi.unstubAllGlobals());

const HOUR = 3_600_000;
const ep = (id: number, season: number, number: number, airedAt: number | null) => ({
  id,
  season,
  number,
  name: `Capítulo ${number}`,
  airedAt,
  airPrecision: 'exact' as const,
  isSpecial: false,
});

const watchOps = (calls: Call[]) =>
  calls
    .filter((c) => c.method === 'POST' && c.path === '/watch-states')
    .map((c) => (c.body as { ops: { episodeId: number; watched: boolean }[] }).ops);

describe('auth gate', () => {
  it('shows the sign-in screen when /me answers 401', async () => {
    renderApp('/', () => ({ status: 401, body: { error: 'unauthorized' } }));
    expect(await screen.findByRole('button', { name: 'Ingresar con passkey' })).toBeTruthy();
  });
});

describe('first-time setup', () => {
  async function submitToken(status: number, body: object) {
    const { calls } = renderApp('/', ({ path }) =>
      path === '/auth/passkey/register/options'
        ? { status, body }
        : { status: 401, body: { error: 'unauthorized' } },
    );
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('button', { name: 'Primera vez: configurar la cuenta' }),
    );
    const token = screen.getByLabelText('Token de configuración');
    await user.type(token, 'abc-token');
    await user.click(screen.getByRole('button', { name: 'Crear passkey' }));
    return { calls, token };
  }

  it('keeps iOS from changing the token as it is typed', async () => {
    const { token } = await submitToken(401, { error: 'unauthorized' });
    expect(token.getAttribute('autocapitalize')).toBe('none');
    expect(token.getAttribute('autocorrect')).toBe('off');
    expect(token.getAttribute('spellcheck')).toBe('false');
  });

  it('says the account already exists, and how to get in, when the Owner exists', async () => {
    const { calls } = await submitToken(409, { error: 'already_bootstrapped' });
    expect(
      await screen.findByText(
        'La cuenta ya está configurada. Volvé e ingresá con tu passkey o con un código de recuperación.',
      ),
    ).toBeTruthy();
    expect(calls.find((c) => c.path === '/auth/passkey/register/options')?.body).toMatchObject({
      bootstrapToken: 'abc-token',
    });
  });

  it('says the token does not match, or the server has no usable token, on a 401', async () => {
    await submitToken(401, { error: 'unauthorized' });
    expect(
      await screen.findByText(
        'El token no coincide, o el servidor no tiene un token de configuración válido (32 caracteres o más).',
      ),
    ).toBeTruthy();
  });
});

describe('session', () => {
  it('goes back to sign-in when a request answers 401 mid-session', async () => {
    let signedIn = true;
    renderApp('/', ({ path }) => {
      if (!signedIn) return { status: 401, body: { error: 'unauthorized' } };
      if (path === '/me') return ME;
      if (path === '/backlog') {
        signedIn = false;
        return { status: 401, body: { error: 'unauthorized' } };
      }
      return undefined;
    });
    expect(await screen.findByRole('button', { name: 'Ingresar con passkey' })).toBeTruthy();
  });

  it('stays signed in, and says so, when sign-out cannot reach the server', async () => {
    renderApp('/ajustes', ({ method, path }) => {
      if (method === 'POST' && path === '/auth/logout') throw new TypeError('Failed to fetch');
      if (path === '/me') return ME;
      if (path === '/auth/passkeys') return { status: 200, body: { passkeys: [] } };
      return undefined;
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Cerrar sesión' }));
    expect(await screen.findByText(/No se pudo cerrar la sesión/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cerrar sesión' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Ingresar con passkey' })).toBeNull();
  });

  it('signs out to the sign-in screen', async () => {
    let signedIn = true;
    const { calls } = renderApp('/ajustes', ({ method, path }) => {
      if (method === 'POST' && path === '/auth/logout') {
        signedIn = false;
        return { status: 204 };
      }
      if (!signedIn) return { status: 401, body: { error: 'unauthorized' } };
      if (path === '/me') return ME;
      if (path === '/auth/passkeys') return { status: 200, body: { passkeys: [] } };
      return undefined;
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Cerrar sesión' }));
    expect(await screen.findByRole('button', { name: 'Ingresar con passkey' })).toBeTruthy();
    expect(calls.some((c) => c.path === '/auth/logout')).toBe(true);
  });
});

describe('Pendientes', () => {
  const now = Date.now();
  const group: BacklogShow = {
    showId: 7,
    showName: 'Severance',
    posterUrl: null,
    pending: 1,
    latestAiredAt: now - HOUR,
    episodes: [ep(71, 2, 5, now - HOUR)],
  };

  it('marks the Next Episode optimistically and undoes it', async () => {
    let backlog = [group];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { calls } = renderApp('/', async ({ method, path }) => {
      if (path === '/me') return ME;
      if (path === '/backlog') return { status: 200, body: { shows: backlog } };
      if (method === 'POST' && path === '/watch-states') {
        await held;
        backlog = [];
        return { status: 200, body: {} };
      }
      return undefined;
    });
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('button', { name: 'Marcar S02E05 de Severance como visto' }),
    );
    // The card is gone while the server has not answered yet.
    expect(await screen.findByText('Estás al día 🎉')).toBeTruthy();
    expect(screen.getByText('Marcado S02E05')).toBeTruthy();
    release();
    expect(watchOps(calls)).toEqual([[expect.objectContaining({ episodeId: 71, watched: true })]]);

    await user.click(screen.getByRole('button', { name: 'Deshacer' }));
    await waitFor(() => expect(watchOps(calls)).toHaveLength(2));
    expect(watchOps(calls)[1]).toEqual([
      expect.objectContaining({ episodeId: 71, watched: false }),
    ]);
  });

  it('ignores a second tap while the first mark is in flight', async () => {
    const two = { ...group, pending: 2, episodes: [...group.episodes, ep(72, 2, 6, now - HOUR)] };
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { calls } = renderApp('/', async ({ method, path }) => {
      if (path === '/me') return ME;
      if (path === '/backlog') return { status: 200, body: { shows: [two] } };
      if (method === 'POST' && path === '/watch-states') {
        await held;
        return { status: 200, body: {} };
      }
      return undefined;
    });
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('button', { name: 'Marcar S02E05 de Severance como visto' }),
    );
    const advanced = await screen.findByRole('button', {
      name: 'Marcar S02E06 de Severance como visto',
    });
    expect(advanced.getAttribute('aria-disabled')).toBe('true');
    await user.click(advanced);
    release();
    await waitFor(() => expect(advanced.getAttribute('aria-disabled')).toBe('false'));
    expect(watchOps(calls)).toHaveLength(1);
  });

  it('refuses to mark offline instead of queueing the mark (FR-26)', async () => {
    onlineManager.setOnline(false);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      const { calls } = renderApp('/', ({ method, path }) => {
        if (path === '/me') return ME;
        if (path === '/backlog') return { status: 200, body: { shows: [group] } };
        if (method === 'POST' && path === '/watch-states') throw new TypeError('Failed to fetch');
        return undefined;
      });
      const user = userEvent.setup();
      await user.click(
        await screen.findByRole('button', { name: 'Marcar S02E05 de Severance como visto' }),
      );
      expect(
        await screen.findByText('Sin conexión: para marcar hace falta internet.'),
      ).toBeTruthy();
      const button = await screen.findByRole('button', {
        name: 'Marcar S02E05 de Severance como visto',
      });
      expect(button.getAttribute('aria-disabled')).toBe('false');
      expect(watchOps(calls)).toHaveLength(1);
    } finally {
      onlineManager.setOnline(true);
      vi.restoreAllMocks();
    }
  });

  it('rolls back and says so when marking fails', async () => {
    renderApp('/', ({ method, path }) => {
      if (path === '/me') return ME;
      if (path === '/backlog') return { status: 200, body: { shows: [group] } };
      if (method === 'POST' && path === '/watch-states') {
        return { status: 503, body: { error: 'unavailable' } };
      }
      return undefined;
    });
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('button', { name: 'Marcar S02E05 de Severance como visto' }),
    );
    expect(await screen.findByText('No se pudo guardar. Probá de nuevo.')).toBeTruthy();
    expect(
      await screen.findByRole('button', { name: 'Marcar S02E05 de Severance como visto' }),
    ).toBeTruthy();
    expect(screen.queryByText('Deshacer')).toBeNull();
  });
});

describe('Show detail', () => {
  const now = Date.now();
  const detail = (tracked: boolean): ShowDetail => ({
    id: 7,
    name: 'Severance',
    status: 'Running',
    posterUrl: null,
    backgroundUrl: null,
    networkCountry: 'US',
    tracked: tracked ? { status: 'watching', addedAt: now - 100 * HOUR } : null,
    seasons: [
      {
        season: 1,
        episodes: [
          { ...ep(1, 1, 1, now - 30 * HOUR), watched: false },
          { ...ep(2, 1, 2, now - 20 * HOUR), watched: false },
          { ...ep(3, 1, 3, now - 10 * HOUR), watched: false },
          { ...ep(4, 1, 4, now + 10 * HOUR), watched: false },
        ],
      },
    ],
    specials: [],
  });

  it('offers to mark the earlier Unwatched Episodes too', async () => {
    const { calls } = renderApp('/series/7', ({ method, path }) => {
      if (path === '/me') return ME;
      if (path === '/shows/7') return { status: 200, body: detail(true) };
      if (method === 'POST' && path === '/watch-states') return { status: 200, body: {} };
      return undefined;
    });
    const user = userEvent.setup();
    expect(await screen.findByText('0 de 3 vistos')).toBeTruthy();
    expect(
      (screen.getByRole('checkbox', { name: 'S01E04 visto' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: 'S01E03 visto' }));
    const sheet = await screen.findByRole('dialog', {
      name: '¿Marcar también los 2 anteriores?',
    });
    await user.click(within(sheet).getByRole('button', { name: 'Marcar 3' }));
    await waitFor(() => expect(watchOps(calls)).toHaveLength(1));
    expect(watchOps(calls)[0]!.map((o) => [o.episodeId, o.watched])).toEqual([
      [1, true],
      [2, true],
      [3, true],
    ]);
  });

  it('shows not found for an id that is not a Show id', async () => {
    renderApp('/series/abc', ({ path }) => (path === '/me' ? ME : undefined));
    expect(await screen.findByText('No encontramos esa serie.')).toBeTruthy();
  });

  it('does not send Watch States for an untracked Show', async () => {
    const { calls } = renderApp('/series/7', ({ path }) => {
      if (path === '/me') return ME;
      if (path === '/shows/7') return { status: 200, body: detail(false) };
      return undefined;
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('checkbox', { name: 'S01E01 visto' }));
    expect(await screen.findByText('Agregá la serie para marcar capítulos.')).toBeTruthy();
    expect(watchOps(calls)).toHaveLength(0);
  });
});
