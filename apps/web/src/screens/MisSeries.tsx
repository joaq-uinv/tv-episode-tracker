import type { ShowStatus } from '@tet/shared';
import { useDeferredValue, useState } from 'react';
import { Link } from 'react-router';
import { useSearch, useTrackedShows } from '../api/hooks';
import type { SearchResult } from '../api/types';
import { Poster } from '../components/Poster';
import { LoadError, Loading } from '../components/States';
import { SHOW_STATUSES, STATUS_TAB_LABEL } from '../lib/status';
import { AddShowSheet } from './AddShowSheet';

/** Tracked Shows by Show Status, plus search to add (design §3.3, FR-10, FR-13). */
export function MisSeries() {
  const [filter, setFilter] = useState<ShowStatus>('watching');
  const [query, setQuery] = useState('');
  const deferred = useDeferredValue(query.trim());
  const [adding, setAdding] = useState<SearchResult | null>(null);
  const shows = useTrackedShows();
  const search = useSearch(deferred);
  const searching = deferred.length >= 2;
  const tracked = new Set(shows.data?.map((s) => s.showId));
  const visible = shows.data?.filter((s) => s.status === filter) ?? [];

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
            {SHOW_STATUSES.map((s) => {
              const count = shows.data?.filter((x) => x.status === s).length ?? 0;
              return (
                <button
                  key={s}
                  type="button"
                  aria-pressed={filter === s}
                  onClick={() => setFilter(s)}
                >
                  {STATUS_TAB_LABEL[s]} <span className="count">{count}</span>
                </button>
              );
            })}
          </div>
          {shows.isPending && <Loading />}
          {shows.isError && <LoadError error={shows.error} retry={() => void shows.refetch()} />}
          {shows.data && visible.length === 0 && (
            <p className="muted center">Nada acá todavía. Buscá una serie para agregarla.</p>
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
