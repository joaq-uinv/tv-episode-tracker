import { Link } from 'react-router';
import { useBacklog, useMarkEpisodes, useMarkingShows } from '../api/hooks';
import { CheckIcon } from '../components/Check';
import { Poster } from '../components/Poster';
import { useSnackbar } from '../components/Snackbar';
import { LoadError, Loading } from '../components/States';
import { episodeCode, episodeLabel, relativePast } from '../lib/format';

/** Home: the Backlog, one card per Show (design §3.1, spec FR-24). */
export function Pendientes() {
  const backlog = useBacklog();
  const mark = useMarkEpisodes();
  const snack = useSnackbar();
  const marking = useMarkingShows();
  const total = backlog.data?.reduce((n, g) => n + g.pending, 0) ?? 0;
  const now = Date.now();

  return (
    <>
      <header className="screen-header">
        <h1>Pendientes</h1>
        {backlog.data && (
          <p className="muted">{total === 1 ? '1 capítulo' : `${total} capítulos`}</p>
        )}
      </header>
      {backlog.isPending && <Loading />}
      {backlog.isError && <LoadError error={backlog.error} retry={() => void backlog.refetch()} />}
      {backlog.data?.length === 0 && (
        <div className="empty">
          <strong>Estás al día 🎉</strong>
          <span className="muted">
            Mirá lo que viene en <Link to="/proximos">Próximos</Link>.
          </span>
        </div>
      )}
      <ul className="cards">
        {backlog.data?.map((group) => {
          const next = group.episodes[0];
          if (!next) return null;
          const more = group.pending - 1;
          const code = episodeCode(next);
          return (
            <li key={group.showId} className="card row">
              <Link className="card-main" to={`/series/${group.showId}?ep=${next.id}`}>
                <Poster id={group.showId} name={group.showName} url={group.posterUrl} width={48} />
                <span className="card-text">
                  <span className="title">{group.showName}</span>
                  <span className="tabular ellipsis">{episodeLabel(next)}</span>
                  <span className="muted small">
                    {next.airedAt !== null && relativePast(next.airedAt, now)}
                    {more > 0 && ` · +${more} más`}
                  </span>
                </span>
              </Link>
              <button
                type="button"
                className="button primary pill"
                aria-label={`Marcar ${code} de ${group.showName} como visto`}
                // The card advances at once; a second tap must not mark the next
                // one. aria-disabled (not disabled) keeps keyboard focus here.
                aria-disabled={marking.has(group.showId)}
                onClick={() => {
                  if (marking.has(group.showId)) return;
                  mark.mutate({ showId: group.showId, episodeIds: [next.id], watched: true });
                  snack({
                    text: `Marcado ${code}`,
                    action: {
                      label: 'Deshacer',
                      run: () =>
                        mark.mutate({
                          showId: group.showId,
                          episodeIds: [next.id],
                          watched: false,
                        }),
                    },
                  });
                }}
              >
                <CheckIcon />
                Visto
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}
