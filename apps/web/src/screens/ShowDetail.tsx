import {
  nextEpisode,
  previousUnwatched,
  seasonEpisodes,
  upToHere,
  type ShowStatus,
} from '@tet/shared';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { ApiError } from '../api/client';
import { useMarkEpisodes, useMe, useShow, useTrack, useUntrack } from '../api/hooks';
import type { ShowDetail as Detail, ShowEpisode } from '../api/types';
import { CheckIcon } from '../components/Check';
import { Poster } from '../components/Poster';
import { Sheet } from '../components/Sheet';
import { useSnackbar } from '../components/Snackbar';
import { LoadError, Loading } from '../components/States';
import { airDateLabel, episodeCode } from '../lib/format';
import { SHOW_STATUSES, STATUS_LABEL } from '../lib/status';

type Ep = ShowEpisode & { showId: number };

const AIRING_LABEL: Record<string, string> = {
  Running: 'En emisión',
  Ended: 'Finalizada',
  'To Be Determined': 'Sin confirmar',
  'In Development': 'En desarrollo',
};

/** Show detail (design §3.4, spec FR-14, FR-20–FR-22). */
export function ShowDetail() {
  const params = useParams();
  const showId = Number(params.id);
  const valid = Number.isSafeInteger(showId) && showId > 0;
  const show = useShow(showId, valid);
  const navigate = useNavigate();
  // Detail is pushed over any tab (design §2): go back where the User came from.
  const canGoBack = (window.history.state as { idx?: number } | null)?.idx;
  const notFound = !valid || (show.error instanceof ApiError && show.error.status === 404);
  return (
    <>
      <header className="screen-header row">
        <button
          type="button"
          className="link"
          onClick={() => void (canGoBack ? navigate(-1) : navigate('/series'))}
        >
          ‹ Volver
        </button>
      </header>
      {notFound ? (
        <p className="muted center">No encontramos esa serie.</p>
      ) : (
        <ShowState show={show} />
      )}
    </>
  );
}

function ShowState({ show }: { show: ReturnType<typeof useShow> }) {
  return (
    <>
      {show.isPending && <Loading />}
      {show.isError && <LoadError error={show.error} retry={() => void show.refetch()} />}
      {show.data && <Body show={show.data} />}
    </>
  );
}

function Body({ show }: { show: Detail }) {
  const me = useMe();
  const timeZone = me.data?.timeZone ?? 'America/Argentina/Buenos_Aires';
  const [search] = useSearchParams();
  const focusEp = Number(search.get('ep')) || null;
  const mark = useMarkEpisodes();
  const snack = useSnackbar();
  const [statusOpen, setStatusOpen] = useState(false);
  const [ask, setAsk] = useState<{ target: Ep; previous: Ep[] } | null>(null);
  const now = Date.now();

  const episodes = useMemo<Ep[]>(
    () =>
      [...show.seasons.flatMap((s) => s.episodes), ...show.specials].map((e) => ({
        ...e,
        showId: show.id,
      })),
    [show],
  );
  const watched = new Set(episodes.filter((e) => e.watched).map((e) => e.id));
  const next = nextEpisode(episodes, watched, now);
  const regular = episodes.filter((e) => !e.isSpecial);
  const aired = regular.filter((e) => e.airedAt !== null && e.airedAt <= now);
  const seen = aired.filter((e) => e.watched).length;
  const focusSeason = episodes.find((e) => e.id === focusEp)?.season ?? next?.season;

  useEffect(() => {
    if (!focusEp) return;
    document.getElementById(`ep-${focusEp}`)?.scrollIntoView?.({ block: 'center' });
  }, [focusEp]);

  function send(ids: number[], value: boolean, text: string) {
    if (ids.length === 0) return;
    if (!show.tracked) {
      // The API refuses Watch States for untracked Shows (FR-20).
      snack({ text: 'Agregá la serie para marcar capítulos.' });
      return;
    }
    mark.mutate({ showId: show.id, episodeIds: ids, watched: value });
    snack({
      text,
      action: {
        label: 'Deshacer',
        run: () => mark.mutate({ showId: show.id, episodeIds: ids, watched: !value }),
      },
    });
  }

  function toggle(ep: Ep) {
    if (ep.watched) {
      send([ep.id], false, `Desmarcado ${episodeCode(ep)}`);
      return;
    }
    const previous = ep.isSpecial ? [] : previousUnwatched(episodes, watched, ep, now);
    if (previous.length > 0) setAsk({ target: ep, previous });
    else send([ep.id], true, `Marcado ${episodeCode(ep)}`);
  }

  const markable = (list: Ep[]) =>
    list.filter((e) => !e.watched && e.airedAt !== null && e.airedAt <= now).map((e) => e.id);

  return (
    <>
      <section className="hero">
        {show.backgroundUrl && (
          <img className="hero-bg" src={show.backgroundUrl} alt="" aria-hidden="true" />
        )}
        <div className="hero-content row">
          <Poster id={show.id} name={show.name} url={show.posterUrl} width={96} />
          <div className="stack">
            <h1>{show.name}</h1>
            {show.status && (
              <span className="muted small">{AIRING_LABEL[show.status] ?? show.status}</span>
            )}
            <button type="button" className="chip" onClick={() => setStatusOpen(true)}>
              {show.tracked ? STATUS_LABEL[show.tracked.status] : 'Agregar'} ▾
            </button>
          </div>
        </div>
      </section>

      <p className="muted">
        {seen} de {aired.length} vistos
      </p>

      {show.seasons.map((s) => (
        <Season
          key={s.season}
          title={`Temporada ${s.season}`}
          episodes={seasonEpisodes(episodes, s.season).filter((e) => !e.isSpecial)}
          open={s.season === focusSeason}
          timeZone={timeZone}
          now={now}
          onToggle={toggle}
          onMarkAll={(list) => {
            const ids = markable(list);
            send(ids, true, `Marcada T${s.season} (${ids.length})`);
          }}
          onUpToHere={(ep) => {
            const ids = markable(upToHere(episodes, ep));
            send(ids, true, `Marcado hasta ${episodeCode(ep)}`);
          }}
        />
      ))}
      {show.specials.length > 0 && (
        <Season
          title="Especiales"
          episodes={episodes.filter((e) => e.isSpecial)}
          open={episodes.some((e) => e.isSpecial && e.id === focusEp)}
          timeZone={timeZone}
          now={now}
          onToggle={toggle}
          onMarkAll={(list) => {
            const ids = markable(list);
            send(ids, true, `Marcados ${ids.length} especiales`);
          }}
        />
      )}

      {ask && (
        <Sheet
          open
          title={
            ask.previous.length === 1
              ? '¿Marcar también el anterior?'
              : `¿Marcar también los ${ask.previous.length} anteriores?`
          }
          onClose={() => setAsk(null)}
        >
          <div className="row gap end">
            <button
              type="button"
              className="button"
              onClick={() => {
                send([ask.target.id], true, `Marcado ${episodeCode(ask.target)}`);
                setAsk(null);
              }}
            >
              Solo este
            </button>
            <button
              type="button"
              className="button primary"
              onClick={() => {
                const ids = [...ask.previous.map((e) => e.id), ask.target.id];
                send(ids, true, `Marcados ${ids.length} capítulos`);
                setAsk(null);
              }}
            >
              Marcar {ask.previous.length + 1}
            </button>
          </div>
        </Sheet>
      )}
      {statusOpen && <StatusSheet show={show} onClose={() => setStatusOpen(false)} />}
    </>
  );
}

function Season({
  title,
  episodes,
  open,
  timeZone,
  now,
  onToggle,
  onMarkAll,
  onUpToHere,
}: {
  title: string;
  episodes: Ep[];
  open: boolean;
  timeZone: string;
  now: number;
  onToggle: (ep: Ep) => void;
  onMarkAll: (episodes: Ep[]) => void;
  onUpToHere?: (ep: Ep) => void;
}) {
  // Opened once from the Next Episode; marking must not collapse the season in use.
  const [initiallyOpen] = useState(open);
  const seen = episodes.filter((e) => e.watched).length;
  const pendingAired = episodes.some((e) => !e.watched && e.airedAt !== null && e.airedAt <= now);
  return (
    <details className="season" open={initiallyOpen}>
      <summary>
        <span className="strong">{title}</span>
        <span className="muted tabular">
          {seen}/{episodes.length}
        </span>
      </summary>
      {pendingAired && (
        <button type="button" className="link" onClick={() => onMarkAll(episodes)}>
          Marcar {title === 'Especiales' ? 'especiales' : 'temporada'}
        </button>
      )}
      <ul className="episodes">
        {episodes.map((ep) => {
          const isAired = ep.airedAt !== null && ep.airedAt <= now;
          const label = ep.isSpecial ? episodeCode(ep) : `E${String(ep.number).padStart(2, '0')}`;
          return (
            <li key={ep.id} id={`ep-${ep.id}`} className={isAired ? 'episode' : 'episode unaired'}>
              <button
                type="button"
                className="check"
                role="checkbox"
                aria-checked={ep.watched}
                aria-label={`${episodeCode(ep)} visto`}
                disabled={!isAired && !ep.watched}
                onClick={() => onToggle(ep)}
              >
                <span className="check-box">{ep.watched && <CheckIcon size={16} />}</span>
              </button>
              <span className="card-text">
                <span className="ellipsis">
                  {label}
                  {ep.name ? ` · ${ep.name}` : ''}
                </span>
                <span className="muted small tabular">{airDateLabel(ep, timeZone)}</span>
              </span>
              {onUpToHere && isAired && (
                <button
                  type="button"
                  className="link subtle small"
                  aria-label={`Marcar hasta ${episodeCode(ep)}`}
                  onClick={() => onUpToHere(ep)}
                >
                  Hasta aquí
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

function StatusSheet({ show, onClose }: { show: Detail; onClose: () => void }) {
  const track = useTrack();
  const untrack = useUntrack();
  const navigate = useNavigate();
  const snack = useSnackbar();
  const current = show.tracked?.status;
  const choose = (status: ShowStatus) => {
    track.mutate(
      { showId: show.id, status },
      { onError: () => snack({ text: 'No se pudo cambiar el estado.' }) },
    );
    onClose();
  };
  return (
    <Sheet open title="Estado" onClose={onClose}>
      <div className="stack">
        {SHOW_STATUSES.map((s) => (
          <button
            key={s}
            type="button"
            className="button wide"
            aria-pressed={current === s}
            onClick={() => choose(s)}
          >
            {STATUS_LABEL[s]}
          </button>
        ))}
        {show.tracked && (
          <button
            type="button"
            className="button wide danger"
            onClick={() => {
              untrack.mutate(show.id, {
                onSuccess: () => snack({ text: `Quitada ${show.name}` }),
                onError: () => snack({ text: 'No se pudo quitar.' }),
              });
              onClose();
              void navigate('/series');
            }}
          >
            Quitar de mis series
          </button>
        )}
      </div>
    </Sheet>
  );
}
