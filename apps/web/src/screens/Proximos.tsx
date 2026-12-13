import { Link } from 'react-router';
import { useMe, useUpcoming } from '../api/hooks';
import { Poster } from '../components/Poster';
import { LoadError, Loading } from '../components/States';
import { groupUpcoming } from '../lib/format';

/** Episodes of Watching shows in the next 14 days, by day (design §3.2, FR-25). */
export function Proximos() {
  const me = useMe();
  const upcoming = useUpcoming();
  const timeZone = me.data?.timeZone ?? 'America/Argentina/Buenos_Aires';
  const days = upcoming.data ? groupUpcoming(upcoming.data, Date.now(), timeZone) : [];

  return (
    <>
      <header className="screen-header">
        <h1>Próximos</h1>
        <p className="muted">Próximos 14 días · tu hora local</p>
      </header>
      {upcoming.isPending && <Loading />}
      {upcoming.isError && (
        <LoadError error={upcoming.error} retry={() => void upcoming.refetch()} />
      )}
      {upcoming.data?.length === 0 && (
        <div className="empty">
          <span className="muted">Nada en los próximos 14 días.</span>
        </div>
      )}
      {days.map((day) => (
        <section key={day.key} className="day">
          <h2 className="section-title">{day.label}</h2>
          <ul className="cards">
            {day.rows.map((row) => (
              <li key={row.key} className="card">
                <Link className="card-main" to={`/series/${row.showId}?ep=${row.episodeIds[0]}`}>
                  <Poster id={row.showId} name={row.showName} url={row.posterUrl} width={36} />
                  <span className="card-text">
                    <span className="title">{row.showName}</span>
                    <span className="muted small tabular">{row.code}</span>
                  </span>
                  <span className="time tabular">{row.time}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}
