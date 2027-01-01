import type { ShowStatus } from '@tet/shared';
import {
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useSnackbar } from '../components/Snackbar';
import { api, ApiError, isUnauthorized, newOpId } from './client';
import { clearOfflineCache } from './offlineCache';
import type {
  BacklogShow,
  Me,
  PasskeySummary,
  SettingsPatch,
  TelegramLink,
  TraktImport,
  TraktLink,
  SearchResult,
  ShowDetail,
  SystemStatus,
  TrackedShowSummary,
  UpcomingEpisode,
  WatchOp,
} from './types';

export const keys = {
  me: ['me'] as const,
  backlog: ['backlog'] as const,
  upcoming: ['upcoming'] as const,
  shows: ['shows'] as const,
  show: (id: number) => ['show', id] as const,
  search: (q: string) => ['search', q] as const,
  passkeys: ['passkeys'] as const,
  mark: ['mark'] as const,
  settings: ['settings'] as const,
  telegram: ['telegram'] as const,
  trakt: ['trakt'] as const,
  traktImport: ['trakt', 'import'] as const,
  system: ['system'] as const,
};

/** The signed-in User; a 401 means "show the sign-in screen". */
export function useMe() {
  return useQuery({
    queryKey: keys.me,
    queryFn: ({ signal }) => api<Me>('/me', { signal }),
    retry: (count, error) => !isUnauthorized(error) && count < 2,
    staleTime: 5 * 60_000,
    // The passkey prompt moves focus away and back; a refetch then could
    // swap the sign-in screen out before the recovery codes are shown.
    refetchOnWindowFocus: false,
  });
}

export const useBacklog = () =>
  useQuery({
    queryKey: keys.backlog,
    queryFn: async ({ signal }) =>
      (await api<{ shows: BacklogShow[] }>('/backlog', { signal })).shows,
  });

export const useUpcoming = () =>
  useQuery({
    queryKey: keys.upcoming,
    queryFn: async ({ signal }) =>
      (await api<{ episodes: UpcomingEpisode[] }>('/upcoming?days=14', { signal })).episodes,
  });

export const useTrackedShows = () =>
  useQuery({
    queryKey: keys.shows,
    queryFn: async ({ signal }) =>
      (await api<{ shows: TrackedShowSummary[] }>('/shows', { signal })).shows,
  });

export const useShow = (id: number, enabled = true) =>
  useQuery({
    queryKey: keys.show(id),
    queryFn: ({ signal }) => api<ShowDetail>(`/shows/${id}`, { signal }),
    enabled: enabled && Number.isInteger(id) && id > 0,
  });

export const useSearch = (q: string) =>
  useQuery({
    queryKey: keys.search(q),
    queryFn: async () =>
      (await api<{ results: SearchResult[] }>(`/catalog/search?q=${encodeURIComponent(q)}`))
        .results,
    enabled: q.trim().length >= 2,
    staleTime: 60 * 60_000,
  });

/** `value`, once it has stopped changing for `ms` (search-as-you-type). */
export function useDebounced<T>(value: T, ms = 300): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

export const usePasskeys = () =>
  useQuery({
    queryKey: keys.passkeys,
    queryFn: async ({ signal }) =>
      (await api<{ passkeys: PasskeySummary[] }>('/auth/passkeys', { signal })).passkeys,
  });

/** Everything that depends on Watch States or Tracked Shows. */
function invalidateTracking(qc: QueryClient, showId?: number) {
  void qc.invalidateQueries({ queryKey: keys.backlog });
  void qc.invalidateQueries({ queryKey: keys.upcoming });
  void qc.invalidateQueries({ queryKey: keys.shows });
  if (showId !== undefined) void qc.invalidateQueries({ queryKey: keys.show(showId) });
}

/** Builds explicit ops for a target state (never "toggle"; architecture §7). */
export function watchOps(episodeIds: readonly number[], watched: boolean): WatchOp[] {
  const changedAt = Date.now();
  return episodeIds.map((episodeId) => ({ opId: newOpId(), episodeId, watched, changedAt }));
}

/** The Worker's limit per POST /watch-states (apps/worker/src/http/tracking.ts). */
const MAX_OPS = 1000;

export interface MarkVars {
  showId: number;
  episodeIds: number[];
  watched: boolean;
}

/**
 * Marks Episodes Watched/Unwatched with an optimistic update of the
 * Backlog and the Show detail, rolled back on error (spec FR-20).
 */
export function useMarkEpisodes() {
  const qc = useQueryClient();
  const snack = useSnackbar();
  return useMutation({
    mutationKey: keys.mark,
    mutationFn: async ({ episodeIds, watched }: MarkVars) => {
      // POST /watch-states takes at most MAX_OPS ops; each op is idempotent,
      // so a failed chunk can be retried without duplicating the others.
      const ops = watchOps(episodeIds, watched);
      for (let i = 0; i < ops.length; i += MAX_OPS) {
        await api('/watch-states', { body: { ops: ops.slice(i, i + MAX_OPS) } });
      }
    },
    onMutate: async ({ showId, episodeIds, watched }: MarkVars) => {
      await Promise.all([
        qc.cancelQueries({ queryKey: keys.backlog }),
        qc.cancelQueries({ queryKey: keys.show(showId) }),
      ]);
      const backlog = qc.getQueryData<BacklogShow[]>(keys.backlog);
      const show = qc.getQueryData<ShowDetail>(keys.show(showId));
      const ids = new Set(episodeIds);
      if (backlog && watched) {
        qc.setQueryData<BacklogShow[]>(keys.backlog, removeFromBacklog(backlog, showId, ids));
      }
      if (show) {
        const mark = (e: ShowDetail['specials'][number]) => (ids.has(e.id) ? { ...e, watched } : e);
        qc.setQueryData<ShowDetail>(keys.show(showId), {
          ...show,
          seasons: show.seasons.map((s) => ({ ...s, episodes: s.episodes.map(mark) })),
          specials: show.specials.map(mark),
        });
      }
      return { backlog, show };
    },
    onError: (error, { showId }, context) => {
      if (context?.backlog) qc.setQueryData(keys.backlog, context.backlog);
      if (context?.show) qc.setQueryData(keys.show(showId), context.show);
      // Replaces the "Marcado … · Deshacer" snackbar, which no longer holds.
      if (isUnauthorized(error)) return;
      const offline = typeof navigator !== 'undefined' && !navigator.onLine;
      snack({
        text: offline
          ? 'Sin conexión: para marcar hace falta internet.'
          : 'No se pudo guardar. Probá de nuevo.',
      });
    },
    onSettled: (_data, _error, { showId }) => invalidateTracking(qc, showId),
  });
}

/** Shows with a mark in flight, across every caller of useMarkEpisodes. */
export function useMarkingShows(): ReadonlySet<number> {
  const showIds = useMutationState({
    filters: { mutationKey: keys.mark, status: 'pending' },
    select: (m) => (m.state.variables as MarkVars | undefined)?.showId,
  });
  return new Set(showIds.filter((id): id is number => id !== undefined));
}

/** The Backlog without the given Episodes of one Show (optimistic "Visto"). */
export function removeFromBacklog(
  backlog: BacklogShow[],
  showId: number,
  episodeIds: ReadonlySet<number>,
): BacklogShow[] {
  return backlog.flatMap((group) => {
    if (group.showId !== showId) return [group];
    const episodes = group.episodes.filter((e) => !episodeIds.has(e.id));
    const removed = group.episodes.length - episodes.length;
    const pending = group.pending - removed;
    return pending > 0 && episodes.length > 0 ? [{ ...group, episodes, pending }] : [];
  });
}

/** PATCH /me/settings; the answer is the new profile (spec FR-32, FR-35). */
export function useUpdateSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: keys.settings,
    mutationFn: (patch: SettingsPatch) => api<Me>('/me/settings', { method: 'PATCH', body: patch }),
    // Answers can arrive out of order: only the last one in flight is
    // trusted, and /me is read again once none is left. (isMutating counts
    // this mutation too: it is still pending while these callbacks run.)
    onSuccess: (me) => {
      if (qc.isMutating({ mutationKey: keys.settings }) === 1) qc.setQueryData(keys.me, me);
    },
    onSettled: () => {
      if (qc.isMutating({ mutationKey: keys.settings }) === 1) {
        void qc.invalidateQueries({ queryKey: keys.me });
      }
    },
  });
}

export const useTelegramLink = () =>
  useQuery({
    queryKey: keys.telegram,
    queryFn: ({ signal }) => api<TelegramLink>('/telegram/link', { signal }),
  });

export function useUnlinkTelegram() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api('/telegram/link', { method: 'DELETE' }),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.telegram }),
  });
}

export const useTraktLink = () =>
  useQuery({
    queryKey: keys.trakt,
    queryFn: ({ signal }) => api<TraktLink>('/trakt/link', { signal }),
  });

/** The import; checked every minute while it runs (the scheduler works every 5). */
export const useTraktImport = (enabled: boolean) =>
  useQuery({
    queryKey: keys.traktImport,
    queryFn: ({ signal }) => api<TraktImport>('/trakt/import', { signal }),
    enabled,
    refetchInterval: (q) => (q.state.data?.status === 'running' ? 60_000 : false),
  });

/** Confirm, cancel or start again (Reimportar) the import. */
export function useTraktImportAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (action: 'confirm' | 'cancel' | 'reimport') =>
      action === 'confirm'
        ? api('/trakt/import/confirm', { body: {} })
        : action === 'cancel'
          ? api('/trakt/import', { method: 'DELETE' })
          : api('/trakt/reimport', { body: {} }),
    onSettled: (_d, _e, action) => {
      void qc.invalidateQueries({ queryKey: keys.trakt });
      // Confirming adds Tracked Shows and Watch States.
      if (action === 'confirm') void qc.invalidateQueries();
    },
  });
}

export function useUnlinkTrakt() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<{ revoked: boolean }>('/trakt/link', { method: 'DELETE' }),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.trakt }),
  });
}

export function useTrack() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ showId, status }: { showId: number; status: ShowStatus }) =>
      api(`/shows/${showId}`, { method: 'PUT', body: { status } }),
    onSettled: (_d, _e, { showId }) => invalidateTracking(qc, showId),
  });
}

export function useUntrack() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (showId: number) => api(`/shows/${showId}`, { method: 'DELETE' }),
    onSettled: (_d, _e, showId) => invalidateTracking(qc, showId),
  });
}

/**
 * Forgets everything cached for the current User, so the next one never
 * sees it, and asks /me again: a 401 there shows the sign-in screen.
 */
export function dropSession(qc: QueryClient) {
  void forgetUserData(qc).then(() => qc.resetQueries({ queryKey: keys.me }));
  // Removed at once, so nothing of this User renders while the cache clears.
  qc.removeQueries({ predicate: (q) => q.queryKey[0] !== keys.me[0] });
}

/**
 * Forgets the previous User's data before anyone signs in: aborts their
 * requests in flight (so the service worker stores no late answer), drops
 * the in-memory cache, then deletes the offline copy.
 */
export async function forgetUserData(qc: QueryClient): Promise<void> {
  const notMe = {
    predicate: (q: { queryKey: readonly unknown[] }) => q.queryKey[0] !== keys.me[0],
  };
  await qc.cancelQueries(notMe);
  qc.removeQueries(notMe);
  await clearOfflineCache();
}

export function useLogout() {
  const qc = useQueryClient();
  const snack = useSnackbar();
  return useMutation({
    mutationFn: () => api('/auth/logout', { method: 'POST', body: {} }),
    // Only a revoked session signs out: if the server did not answer, the
    // cookie still works, so looking signed out would mislead the next
    // person at this device. (A 401 means already signed out: the
    // MutationCache handler drops the session.)
    onSuccess: () => dropSession(qc),
    onError: (error) => {
      if (!isUnauthorized(error)) {
        snack({ text: 'No se pudo cerrar la sesión. Necesitás conexión; probá de nuevo.' });
      }
    },
  });
}

/**
 * Ajustes → Estado del sistema (spec FR-72), asked only for the Owner
 * (`enabled`); a 403 all the same (ownership moved) reads as null, which
 * hides the group. Never kept offline (vite.config.ts caches only the
 * reading screens' answers).
 */
export const useSystemStatus = (enabled: boolean) =>
  useQuery({
    queryKey: keys.system,
    enabled,
    queryFn: async ({ signal }) => {
      try {
        return await api<SystemStatus>('/system/status', { signal });
      } catch (error) {
        if (error instanceof ApiError && error.status === 403) return null;
        throw error;
      }
    },
  });
