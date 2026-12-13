import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SearchResult, ShowDetail } from '../api/types';
import { ME, renderApp, type Call } from '../test/harness';

afterEach(() => vi.unstubAllGlobals());

const HOUR = 3_600_000;
const patches = (calls: Call[]) =>
  calls.filter((c) => c.method === 'PATCH' && c.path === '/me/settings').map((c) => c.body);

function settingsServer(me = ME.body) {
  let current = { ...me, quietStart: '00:00', quietEnd: '08:00', digestEnabled: true };
  return ({ method, path, body }: Call) => {
    if (path === '/me' && method === 'GET') return { status: 200, body: current };
    if (path === '/auth/passkeys') return { status: 200, body: { passkeys: [] } };
    if (path === '/me/settings') {
      current = { ...current, ...(body as object) };
      return { status: 200, body: current };
    }
    return undefined;
  };
}

describe('Ajustes', () => {
  it('turns the Weekly Digest off', async () => {
    const { calls } = renderApp('/ajustes', settingsServer());
    const user = userEvent.setup();
    const digest = await screen.findByRole('checkbox', { name: 'Resumen semanal (lunes 09:00)' });
    expect((digest as HTMLInputElement).checked).toBe(true);
    await user.click(digest);
    await waitFor(() => expect((digest as HTMLInputElement).checked).toBe(false));
    expect(patches(calls)).toEqual([{ digestEnabled: false }]);
  });

  it('saves Quiet Hours and turns them off as an empty window', async () => {
    const { calls } = renderApp('/ajustes', settingsServer());
    const user = userEvent.setup();
    const from = await screen.findByLabelText('Desde');
    await user.clear(from);
    await user.type(from, '23:00');
    await user.click(screen.getByRole('button', { name: 'Guardar horario' }));
    await screen.findByText('Horas de silencio guardadas.');
    await user.click(screen.getByRole('checkbox', { name: 'Horas de silencio' }));
    await waitFor(() => expect(screen.queryByLabelText('Desde')).toBeNull());
    expect(patches(calls)).toEqual([
      { quietStart: '23:00', quietEnd: '08:00' },
      { quietStart: '00:00', quietEnd: '00:00' },
    ]);
  });

  it('refuses equal start and end', async () => {
    const { calls } = renderApp('/ajustes', settingsServer());
    const user = userEvent.setup();
    const to = await screen.findByLabelText('Hasta');
    await user.clear(to);
    await user.type(to, '00:00');
    await user.click(screen.getByRole('button', { name: 'Guardar horario' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(patches(calls)).toEqual([]);
  });
});

describe('Agregar sheet', () => {
  const now = Date.now();
  const result: SearchResult = {
    id: 9,
    name: 'Marea',
    premiered: '2025-01-01',
    network: 'HBO',
    posterUrl: null,
  };
  const e = (id: number, number: number, airedAt: number) => ({
    id,
    season: 1,
    number,
    name: null,
    airedAt,
    airPrecision: 'exact' as const,
    isSpecial: false,
    watched: false,
  });
  const detail: ShowDetail = {
    id: 9,
    name: 'Marea',
    status: 'Running',
    posterUrl: null,
    backgroundUrl: null,
    networkCountry: 'US',
    tracked: null,
    seasons: [
      {
        season: 1,
        episodes: [e(91, 1, now - 48 * HOUR), e(92, 2, now - HOUR), e(93, 3, now + HOUR)],
      },
    ],
    specials: [],
  };

  async function openSheet(handler: (c: Call) => { status: number; body?: unknown } | undefined) {
    const out = renderApp('/series', (c) => {
      if (c.path === '/me') return ME;
      if (c.path === '/shows' && c.method === 'GET') return { status: 200, body: { shows: [] } };
      if (c.path.startsWith('/catalog/search')) return { status: 200, body: { results: [result] } };
      return handler(c);
    });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Buscar series para agregar'), 'marea');
    await user.click(await screen.findByRole('button', { name: 'Agregar' }));
    await user.click(await screen.findByRole('checkbox', { name: 'Ya vi hasta…' }));
    return { ...out, user };
  }

  it('offers and marks only Aired Episodes', async () => {
    const { calls, user } = await openSheet(({ method, path }) => {
      if (path === '/shows/9' && method === 'GET') return { status: 200, body: detail };
      if (path === '/shows/9' && method === 'PUT') return { status: 200, body: {} };
      if (path === '/watch-states') return { status: 200, body: {} };
      return undefined;
    });
    const select = await screen.findByLabelText('Capítulo');
    expect([...(select as HTMLSelectElement).options].map((o) => o.value)).toEqual(['91', '92']);
    await user.selectOptions(select, '92');
    await user.click(screen.getAllByRole('button', { name: 'Agregar' }).at(-1)!);
    await waitFor(() => expect(calls.some((c) => c.path === '/watch-states')).toBe(true));
    const ops = (
      calls.find((c) => c.path === '/watch-states')!.body as {
        ops: { episodeId: number }[];
      }
    ).ops;
    expect(ops.map((o) => o.episodeId)).toEqual([91, 92]);
  });

  it('shows a retry when the Episodes fail to load', async () => {
    let fail = true;
    const { user } = await openSheet(({ path, method }) => {
      if (path === '/shows/9' && method === 'GET') {
        return fail
          ? { status: 503, body: { error: 'unavailable' } }
          : { status: 200, body: detail };
      }
      return undefined;
    });
    expect(await screen.findByText('No se pudieron cargar los capítulos.')).toBeTruthy();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Reintentar' }));
    expect(await screen.findByLabelText('Capítulo')).toBeTruthy();
  });

  it('says the Show was added when only the marks fail', async () => {
    const { user } = await openSheet(({ method, path }) => {
      if (path === '/shows/9' && method === 'GET') return { status: 200, body: detail };
      if (path === '/shows/9' && method === 'PUT') return { status: 200, body: {} };
      if (path === '/watch-states') return { status: 500, body: { error: 'error' } };
      return undefined;
    });
    await screen.findByLabelText('Capítulo');
    await user.click(screen.getAllByRole('button', { name: 'Agregar' }).at(-1)!);
    expect(await screen.findByText(/La serie quedó agregada/)).toBeTruthy();
  });
});
