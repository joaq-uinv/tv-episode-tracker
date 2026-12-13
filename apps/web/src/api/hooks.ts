import type { ShowStatus } from '@tet/shared';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api, isUnauthorized, newOpId } from './client';
import type {
  BacklogShow,
  Me,
  PasskeySummary,
  SearchResult,
  ShowDetail,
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
};

/** The signed-in User; a 401 means "show the sign-in screen". */
export function useMe() {
  return useQuery({
    queryKey: keys.me,
    queryFn: () => api<Me>('/me'),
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
    queryFn: async () => (await api<{ shows: BacklogShow[] }>('/backlog')).shows,
  });

export const useUpcoming = () =>
  useQuery({
    queryKey: keys.upcoming,
    queryFn: async () => (await api<{ episodes: UpcomingEpisode[] }>('/upcoming?days=14')).episodes,
  });

export const useTrackedShows = () =>
  useQuery({
    queryKey: keys.shows,
    queryFn: async () => (await api<{ shows: TrackedShowSummary[] }>('/shows')).shows,
  });

export const useShow = (id: number, enabled = true) =>
  useQuery({
    queryKey: keys.show(id),
    queryFn: () => api<ShowDetail>(`/shows/${id}`),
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

export const usePasskeys = () =>
  useQuery({
    queryKey: keys.passkeys,
    queryFn: async () => (await api<{ passkeys: PasskeySummary[] }>('/auth/passkeys')).passkeys,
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

interface MarkVars {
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
  return useMutation({
    mutationFn: ({ episodeIds, watched }: MarkVars) =>
      api('/watch-states', { body: { ops: watchOps(episodeIds, watched) } }),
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
    onError: (_error, { showId }, context) => {
      if (context?.backlog) qc.setQueryData(keys.backlog, context.backlog);
      if (context?.show) qc.setQueryData(keys.show(showId), context.show);
    },
    onSettled: (_data, _error, { showId }) => invalidateTracking(qc, showId),
  });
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

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api('/auth/logout', { method: 'POST', body: {} }),
    onSettled: () => {
      qc.clear();
      void qc.invalidateQueries({ queryKey: keys.me });
    },
  });
}
