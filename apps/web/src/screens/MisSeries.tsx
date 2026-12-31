import type { ShowStatus } from '@tet/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { useDebounced, useSearch, useTrackedShows } from '../api/hooks';
import type { SearchResult, TrackedShowSummary } from '../api/types';
import { Poster } from '../components/Poster';
import { LoadError, Loading } from '../components/States';
import { STATUS_TAB_LABEL } from '../lib/status';
import { AddShowSheet } from './AddShowSheet';

/** A Show Status tab, or "Finalizadas" for Completed Shows (spec FR-15). */
type Filter = ShowStatus | 'completed';

// "Finalizadas" sits next to "Viendo", where its shows come from.
const FILTERS: readonly Filter[] = ['watching', 'completed', 'plan_to_watch', 'paused', 'dropped'];

const FILTER_LABEL: Record<Filter, string> = { ...STATUS_TAB_LABEL, completed: 'Finalizadas' };

/** Completed Shows leave "Viendo" for "Finalizadas" until a new Episode is due. */
function inFilter(s: TrackedShowSummary, f: Filter): boolean {
  if (f === 'completed') return s.completed;
  return s.status === f && !s.completed;
}

/** Tracked Shows by Show Status, plus search to add (design §3.3, FR-10, FR-13, FR-15). */
export function MisSeries() {
  const [filter, setFilter] = useState<Filter>('watching');
  const [query, setQuery] = useState('');
  const deferred = useDebounced(query.trim());
  const [adding, setAdding] = useState<SearchResult | null>(null);
  const shows = useTrackedShows();
  const search = useSearch(deferred);
  const searching = deferred.length >= 2;
  const tracked = new Set(shows.data?.map((s) => s.showId));
  const visible = shows.data?.filter((s) => inFilter(s, filter)) ?? [];

  return (
    <>
      <header className="screen-header stack">
        <h1>Mis series</h1>
        <label className="search">
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="M20 20l-3.5-3.5" />
          </svg>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Buscar series para agregar"
            placeholder="Buscar series para agregar…"
          />
        </label>
      </header>

      {searching ? (
        <section aria-label="Resultados">
          {search.isPending && <Loading />}
          {search.isError && <LoadError error={search.error} retry={() => void search.refetch()} />}
          {search.data?.length === 0 && <p className="muted center">Sin resultados.</p>}
          <ul className="cards">
            {search.data?.map((r) => (
              <li key={r.id} className="card row">
                <Link className="card-main" to={`/series/${r.id}`}>
                  <Poster id={r.id} name={r.name} url={r.posterUrl} width={40} />
                  <span className="card-text">
                    <span className="title">{r.name}</span>
                    <span className="muted small">
                      {[r.premiered?.slice(0, 4), r.network].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                </Link>
                {tracked.has(r.id) ? (
                  <span className="muted small">Agregada</span>
                ) : (
                  <button type="button" className="button pill" onClick={() => setAdding(r)}>
                    Agregar
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <>
          <div className="segments" role="group" aria-label="Estado">
            {FILTERS.map((s) => {
              const count = shows.data?.filter((x) => inFilter(x, s)).length ?? 0;
              return (
                <button
                  key={s}
                  type="button"
                  aria-pressed={filter === s}
                  onClick={() => setFilter(s)}
                >
                  {FILTER_LABEL[s]} <span className="count">{count}</span>
                </button>
              );
            })}
          </div>
          {shows.isPending && <Loading />}
          {shows.isError && <LoadError error={shows.error} retry={() => void shows.refetch()} />}
          {shows.data && visible.length === 0 && (
            <p className="muted center">
              {filter === 'completed'
                ? 'Acá van las series que viste completas y no tienen capítulos por salir.'
                : filter === 'watching' && shows.data.some((s) => s.completed)
                  ? 'Estás al día con todas: las encontrás en Finalizadas.'
                  : 'Nada acá todavía. Buscá una serie para agregarla.'}
            </p>
          )}
          <ul className="grid">
            {visible.map((s) => {
              const pct = s.aired === 0 ? 0 : Math.round((s.watchedAired / s.aired) * 100);
              return (
                <li key={s.showId}>
                  <Link
                    className="grid-item"
                    to={`/series/${s.showId}`}
                    aria-label={`Abrir ${s.name}`}
                  >
                    <span className="poster-wrap">
                      <Poster id={s.showId} name={s.name} url={s.posterUrl} width={110} />
                      {s.unwatched > 0 && (
                        <span className="badge" aria-label={`${s.unwatched} sin ver`}>
                          {s.unwatched}
                        </span>
                      )}
                    </span>
                    <span className="progress" aria-hidden="true">
                      <span style={{ width: `${pct}%` }} />
                    </span>
                    <span className="small strong ellipsis">{s.name}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {adding && <AddShowSheet show={adding} onClose={() => setAdding(null)} />}
    </>
  );
}
