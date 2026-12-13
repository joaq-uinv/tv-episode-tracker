import { upToHere, type ShowStatus } from '@tet/shared';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useMarkEpisodes, useShow, useTrack } from '../api/hooks';
import type { SearchResult } from '../api/types';
import { Sheet } from '../components/Sheet';
import { useSnackbar } from '../components/Snackbar';
import { SHOW_STATUSES, STATUS_LABEL } from '../lib/status';

/**
 * "Agregar": pick a Show Status and optionally "Ya vi hasta…" (FR-10, FR-11).
 * Marking up to an Episode sends explicit ops for every earlier non-Special.
 */
export function AddShowSheet({ show, onClose }: { show: SearchResult; onClose: () => void }) {
  const [status, setStatus] = useState<ShowStatus>('watching');
  const [seenSome, setSeenSome] = useState(false);
  const [season, setSeason] = useState<number | null>(null);
  const [episodeId, setEpisodeId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const track = useTrack();
  const mark = useMarkEpisodes();
  const snack = useSnackbar();
  const navigate = useNavigate();
  // Loading the detail fetches the Show's Episodes from the Catalog once.
  const detail = useShow(show.id, seenSome);
  // Only Aired Episodes can be Watched: list those, and seasons that have one.
  const now = Date.now();
  const seasons = (detail.data?.seasons ?? [])
    .map((s) => ({
      ...s,
      episodes: s.episodes.filter((e) => e.airedAt !== null && e.airedAt <= now),
    }))
    .filter((s) => s.episodes.length > 0);
  const chosenSeason = seasons.find((s) => s.season === season) ?? seasons[0];
  const targetId = episodeId ?? chosenSeason?.episodes[0]?.id;
  // With "Ya vi hasta…" ticked, adding waits for the Episodes to load.
  const waitingForEpisodes = seenSome && (detail.isPending || detail.isError);

  async function add() {
    setBusy(true);
    setError(null);
    try {
      await track.mutateAsync({ showId: show.id, status });
    } catch {
      setError('No se pudo agregar. Probá de nuevo.');
      setBusy(false);
      return;
    }
    try {
      const all = seasons.flatMap((s) => s.episodes.map((e) => ({ ...e, showId: show.id })));
      const target = all.find((e) => e.id === targetId);
      if (seenSome && target) {
        const ids = upToHere(all, target).map((e) => e.id);
        await mark.mutateAsync({ showId: show.id, episodeIds: ids, watched: true });
      }
      snack({ text: `Agregada ${show.name}` });
      onClose();
      void navigate(`/series/${show.id}`);
    } catch {
      // Tracking is idempotent, so "Agregar" again just retries the marks.
      setError(
        'La serie quedó agregada, pero no se pudieron marcar los capítulos. Probá de nuevo.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open title={`Agregar ${show.name}`} onClose={onClose}>
      <fieldset className="choices">
        <legend>Estado</legend>
        {SHOW_STATUSES.map((s) => (
          <label key={s} className="choice">
            <input
              type="radio"
              name="status"
              checked={status === s}
              onChange={() => setStatus(s)}
            />
            {STATUS_LABEL[s]}
          </label>
        ))}
      </fieldset>
      <label className="choice">
        <input type="checkbox" checked={seenSome} onChange={(e) => setSeenSome(e.target.checked)} />
        Ya vi hasta…
      </label>
      {seenSome && detail.isPending && <p className="muted small">Cargando capítulos…</p>}
      {seenSome && detail.isError && (
        <div className="row gap">
          <p className="error small">No se pudieron cargar los capítulos.</p>
          <button type="button" className="button" onClick={() => void detail.refetch()}>
            Reintentar
          </button>
        </div>
      )}
      {seenSome && detail.data && seasons.length === 0 && (
        <p className="muted small">Todavía no salió ningún capítulo: no hay nada para marcar.</p>
      )}
      {seenSome && seasons.length > 0 && (
        <div className="row gap">
          <label className="field">
            Temporada
            <select
              value={chosenSeason?.season}
              onChange={(e) => {
                setSeason(Number(e.target.value));
                setEpisodeId(null);
              }}
            >
              {seasons.map((s) => (
                <option key={s.season} value={s.season}>
                  T{s.season}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Capítulo
            <select value={targetId} onChange={(e) => setEpisodeId(Number(e.target.value))}>
              {chosenSeason?.episodes.map((e) => (
                <option key={e.id} value={e.id}>
                  E{e.number}
                  {e.name ? ` · ${e.name}` : ''}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="row gap end">
        <button type="button" className="button" onClick={onClose}>
          Cancelar
        </button>
        <button
          type="button"
          className="button primary"
          disabled={busy || waitingForEpisodes}
          onClick={() => void add()}
        >
          Agregar
        </button>
      </div>
    </Sheet>
  );
}
