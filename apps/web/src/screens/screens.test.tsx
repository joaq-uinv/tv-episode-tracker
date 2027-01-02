import { screen, waitFor, within } from '@testing-library/react';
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

describe('Ajustes → Estado del sistema', () => {
  const job = (name: string, extra = {}) => ({
    job: name,
    lastSuccessAt: null,
    consecutiveFailures: 0,
    lastError: null,
    ...extra,
  });

  it('shows the Owner each job, its failures and the wiring', async () => {
    const server = settingsServer();
    // Before the first render, which fixes the screen's own "now".
    const twoHoursAgo = Date.now() - 2 * HOUR - 60_000;
    renderApp('/ajustes', (call) =>
      call.path === '/system/status'
        ? {
            status: 200,
            body: {
              jobs: [
                job('deliverAlerts', { lastSuccessAt: twoHoursAgo }),
                job('catalogRefresh', { consecutiveFailures: 4, lastError: 'TypeError: boom' }),
              ],
              pendingAlerts: 3,
              botConfigured: true,
              healthcheckConfigured: false,
            },
          }
        : server(call),
    );
    const group = await screen.findByRole('region', { name: 'Estado del sistema' });
    await within(group).findByText('Envío de avisos');
    expect(within(group).getByText('Última pasada completa: hace 2 h')).toBeTruthy();
    expect(within(group).getByText('Última pasada completa: nunca')).toBeTruthy();
    expect(within(group).getByText('Falló 4 veces seguidas')).toBeTruthy();
    expect(within(group).getByText('TypeError: boom')).toBeTruthy();
    expect(within(group).getByText('Configurado')).toBeTruthy();
    expect(within(group).getByText('Sin configurar')).toBeTruthy();
  });

  it('is never asked for, nor shown, for a User who is not the Owner', async () => {
    const server = settingsServer({ ...ME.body, isOwner: false });
    const { calls } = renderApp('/ajustes', (call) =>
      call.path === '/system/status' ? { status: 403, body: { error: 'forbidden' } } : server(call),
    );
    await screen.findByRole('heading', { name: 'Passkeys' });
    expect(screen.queryByRole('heading', { name: 'Estado del sistema' })).toBeNull();
    expect(calls.some((c) => c.path === '/system/status')).toBe(false);
  });

  it('hides the group when the server answers 403 all the same', async () => {
    const server = settingsServer();
    const { calls } = renderApp('/ajustes', (call) =>
      call.path === '/system/status' ? { status: 403, body: { error: 'forbidden' } } : server(call),
    );
    await screen.findByRole('heading', { name: 'Passkeys' });
    await waitFor(() => expect(calls.some((c) => c.path === '/system/status')).toBe(true));
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Estado del sistema' })).toBeNull(),
    );
  });
});

describe('Mis series → Finalizadas', () => {
  const show = (showId: number, name: string, completed: boolean, status = 'watching') => ({
    showId,
    status,
    name,
    posterUrl: null,
    aired: 10,
    unwatched: completed ? 0 : 2,
    watchedAired: completed ? 10 : 8,
    nextEpisodeId: completed ? null : 1,
    completed,
  });

  it('moves Completed Shows out of Viendo into their own tab', async () => {
    renderApp('/series', (c) => {
      if (c.path === '/me') return ME;
      if (c.path === '/shows') {
        return {
          status: 200,
          body: { shows: [show(1, 'El Faro', false), show(2, 'Ciudad Norte', true)] },
        };
      }
      return undefined;
    });
    const user = userEvent.setup();
    expect(await screen.findByRole('link', { name: 'Abrir El Faro' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Abrir Ciudad Norte' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Viendo/ }).textContent).toBe('Viendo 1');

    const tab = screen.getByRole('button', { name: /^Finalizadas/ });
    expect(tab.textContent).toBe('Finalizadas 1');
    await user.click(tab);
    expect(await screen.findByRole('link', { name: 'Abrir Ciudad Norte' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Abrir El Faro' })).toBeNull();
  });

  it('points to Finalizadas when every Watching show is Completed', async () => {
    renderApp('/series', (c) => {
      if (c.path === '/me') return ME;
      if (c.path === '/shows')
        return { status: 200, body: { shows: [show(2, 'Ciudad Norte', true)] } };
      return undefined;
    });
    expect(
      await screen.findByText('Estás al día con todas: las encontrás en Finalizadas.'),
    ).toBeTruthy();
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

describe('Ajustes → Telegram', () => {
  function server(linked: { value: boolean }) {
    return ({ method, path }: Call) => {
      if (path === '/me') return ME;
      if (path === '/auth/passkeys') return { status: 200, body: { passkeys: [] } };
      if (path === '/telegram/link' && method === 'GET') {
        return {
          status: 200,
          body: {
            available: true,
            linked: linked.value,
            linkedAt: linked.value ? Date.now() : null,
          },
        };
      }
      if (path === '/telegram/link-code') {
        return {
          status: 200,
          body: {
            code: '4F2K9QXA',
            expiresAt: Date.now() + 600_000,
            botUsername: 'episodios_bot',
            deepLink: 'https://t.me/episodios_bot?start=4F2K9QXA',
          },
        };
      }
      if (path === '/telegram/link' && method === 'DELETE') {
        linked.value = false;
        return { status: 204 };
      }
      return undefined;
    };
  }

  it('shows a one-time code with the deep link', async () => {
    renderApp('/ajustes', server({ value: false }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Vincular' }));
    expect(await screen.findByText('4F2K 9QXA')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Abrir Telegram' }).getAttribute('href')).toBe(
      'https://t.me/episodios_bot?start=4F2K9QXA',
    );
    expect(screen.getByText(/Vence en 10 minutos/)).toBeTruthy();
  });

  it('unlinks after confirming', async () => {
    const linked = { value: true };
    const { calls } = renderApp('/ajustes', server(linked));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Desvincular' }));
    const sheet = await screen.findByRole('dialog', { name: '¿Desvincular Telegram?' });
    await user.click(within(sheet).getByRole('button', { name: 'Desvincular' }));
    expect(await screen.findByRole('button', { name: 'Vincular' })).toBeTruthy();
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/telegram/link')).toBe(true);
  });
});

describe('Ajustes → Trakt', () => {
  function server(state: { linked: boolean; status?: 'active' | 'needs_relink' }) {
    return ({ method, path }: Call) => {
      if (path === '/me') return ME;
      if (path === '/auth/passkeys') return { status: 200, body: { passkeys: [] } };
      if (path === '/trakt/link' && method === 'GET') {
        return {
          status: 200,
          body: {
            available: true,
            linked: state.linked,
            status: state.linked ? (state.status ?? 'active') : null,
            username: state.linked ? 'owner' : null,
            linkedAt: state.linked ? Date.now() : null,
          },
        };
      }
      if (path === '/trakt/oauth/start') {
        return { status: 200, body: { url: 'https://auth.trakt.tv/oauth/authorize?x=1' } };
      }
      if (path === '/trakt/link' && method === 'DELETE') {
        state.linked = false;
        return { status: 200, body: { revoked: false } };
      }
      return undefined;
    };
  }
  const trakt = () => screen.findByRole('region', { name: 'Trakt' });

  it('starts Trakt’s sign-in when linking', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    const { calls } = renderApp('/ajustes', server({ linked: false }));
    const user = userEvent.setup();
    await user.click(await within(await trakt()).findByRole('button', { name: 'Vincular' }));
    await vi.waitFor(() =>
      expect(assign).toHaveBeenCalledWith('https://auth.trakt.tv/oauth/authorize?x=1'),
    );
    expect(calls.some((c) => c.method === 'POST' && c.path === '/trakt/oauth/start')).toBe(true);
  });

  it('says what the sign-in did and drops it from the URL', async () => {
    const { router } = renderApp('/ajustes?trakt=linked', server({ linked: true }));
    expect(await screen.findByText('Trakt vinculado.')).toBeTruthy();
    expect(await within(await trakt()).findByText(/Conectado como @owner/)).toBeTruthy();
    await vi.waitFor(() => expect(router.state.location.search).toBe(''));
  });

  it('shows the generic message for an unknown result, even an inherited key', async () => {
    renderApp('/ajustes?trakt=__proto__', server({ linked: false }));
    expect(await screen.findByText('No se pudo vincular Trakt. Probá de nuevo.')).toBeTruthy();
  });

  it('still offers Desvincular when Trakt is no longer configured', async () => {
    const answer = server({ linked: true });
    renderApp('/ajustes', (call) => {
      const a = answer(call);
      if (call.path === '/trakt/link' && call.method === 'GET' && a?.body) {
        return { status: 200, body: { ...(a.body as object), available: false } };
      }
      return a;
    });
    const section = await trakt();
    expect(await within(section).findByText(/no está configurado/)).toBeTruthy();
    expect(within(section).getByRole('button', { name: 'Desvincular' })).toBeTruthy();
  });

  it('offers Reconectar when Trakt refused a refresh', async () => {
    renderApp('/ajustes', server({ linked: true, status: 'needs_relink' }));
    const section = await trakt();
    expect(await within(section).findByText('⚠️ Hay que volver a conectar Trakt')).toBeTruthy();
    expect(within(section).getByRole('button', { name: 'Reconectar' })).toBeTruthy();
  });

  function withImport(imp: Record<string, unknown>) {
    const answer = server({ linked: true });
    return renderApp('/ajustes', (call) => {
      if (call.path === '/trakt/import' && call.method === 'GET') return { status: 200, body: imp };
      if (call.path === '/trakt/import/confirm') {
        Object.assign(imp, {
          status: 'confirmed',
          preview: null,
          issues: [{ kind: 'show_not_matched', title: 'Ninguna', year: 1999, episodes: [] }],
        });
        return { status: 200, body: { ok: true } };
      }
      return answer(call);
    });
  }
  const IMPORT = { kind: 'import', listing: false, startedAt: 1, preview: null, issues: [] };

  it('shows the import’s progress while it runs', async () => {
    withImport({ ...IMPORT, status: 'running', showsTotal: 120, showsDone: 40 });
    const section = await trakt();
    expect(await within(section).findByText(/Importando… 40 de 120 series/)).toBeTruthy();
    expect(within(section).getByRole('button', { name: 'Cancelar importación' })).toBeTruthy();
  });

  it('shows the preview once ready, and confirms it', async () => {
    const { calls } = withImport({
      ...IMPORT,
      status: 'ready',
      showsTotal: 3,
      showsDone: 3,
      preview: {
        matched: [
          { showId: 1, name: 'Uno', posterUrl: null, episodes: 10, newEpisodes: 4, tracked: true },
          { showId: 2, name: 'Dos', posterUrl: null, episodes: 3, newEpisodes: 3, tracked: false },
        ],
        notMatched: [{ title: 'Ninguna', year: 1999 }],
        episodesNotMatched: 2,
        toSend: 1,
      },
    });
    const section = await trakt();
    const user = userEvent.setup();
    await user.click(await within(section).findByRole('button', { name: 'Ver vista previa' }));
    const sheet = await screen.findByRole('dialog', { name: 'Vista previa de la importación' });
    expect(
      within(sheet).getByText(/Se agregan 1 serie como “Viendo” y 7 episodios vistos/),
    ).toBeTruthy();
    expect(within(sheet).getByText(/1 episodio visto en la app no está en Trakt/)).toBeTruthy();
    expect(within(sheet).getByText('Ninguna (1999)')).toBeTruthy();
    await user.click(within(sheet).getByRole('button', { name: 'Confirmar' }));
    expect(await screen.findByText('Historial importado.')).toBeTruthy();
    expect(calls.some((c) => c.method === 'POST' && c.path === '/trakt/import/confirm')).toBe(true);
    expect(await within(section).findByRole('button', { name: 'Reimportar' })).toBeTruthy();
    expect(within(section).getByRole('button', { name: 'Sin coincidencia (1)' })).toBeTruthy();
  });

  it('unlinks after confirming, and says when Trakt was not told', async () => {
    const { calls } = renderApp('/ajustes', server({ linked: true }));
    const user = userEvent.setup();
    await user.click(await within(await trakt()).findByRole('button', { name: 'Desvincular' }));
    const sheet = await screen.findByRole('dialog', { name: '¿Desvincular Trakt?' });
    await user.click(within(sheet).getByRole('button', { name: 'Desvincular' }));
    expect(await screen.findByText(/No se pudo avisar a Trakt/)).toBeTruthy();
    expect(await within(await trakt()).findByRole('button', { name: 'Vincular' })).toBeTruthy();
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/trakt/link')).toBe(true);
  });
});
