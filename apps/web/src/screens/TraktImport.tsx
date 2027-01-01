import { useState } from 'react';
import { ApiError } from '../api/client';
import { useTraktImport, useTraktImportAction } from '../api/hooks';
import type { TraktImport as Import } from '../api/types';
import { Sheet } from '../components/Sheet';
import { useSnackbar } from '../components/Snackbar';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const withYear = (title: string, year: number | null) =>
  year === null ? title : `${title} (${year})`;

/**
 * Ajustes → Trakt → import (design §3.5, spec FR-61, FR-66): progress while
 * the scheduler reads Trakt, then "Ver vista previa" with Confirmar and
 * Cancelar; "Reimportar" afterwards, and the "Sin coincidencia" list.
 */
export function TraktImport({ canStart }: { canStart: boolean }) {
  const query = useTraktImport(true);
  const action = useTraktImportAction();
  const snack = useSnackbar();
  const [preview, setPreview] = useState(false);
  const [issues, setIssues] = useState(false);
  const data = query.data;
  if (!data) return null;

  const run = (what: 'confirm' | 'cancel' | 'reimport', done: string) =>
    action.mutate(what, {
      onSuccess: () => {
        setPreview(false);
        snack({ text: done });
      },
      onError: (e) =>
        snack({
          text:
            e instanceof ApiError && e.status === 409
              ? 'La importación cambió mientras tanto. Revisala de nuevo.'
              : 'No se pudo completar. Probá de nuevo.',
        }),
    });

  return (
    <>
      <Status data={data} />
      <div className="row gap" style={{ flexWrap: 'wrap' }}>
        {data.status === 'ready' && (
          <button type="button" className="button primary" onClick={() => setPreview(true)}>
            Ver vista previa
          </button>
        )}
        {(data.status === 'running' || data.status === 'ready') && (
          <button
            type="button"
            className="button"
            disabled={action.isPending}
            onClick={() => run('cancel', 'Importación cancelada. No se cambió nada.')}
          >
            Cancelar importación
          </button>
        )}
        {canStart && data.status !== 'running' && data.status !== 'ready' && (
          <button
            type="button"
            className="button"
            disabled={action.isPending}
            onClick={() =>
              run('reimport', 'Importación iniciada. Te aviso acá cuando esté la vista previa.')
            }
          >
            {data.status === 'confirmed' ? 'Reimportar' : 'Importar historial'}
          </button>
        )}
        {data.issues.length > 0 && (
          <button type="button" className="button" onClick={() => setIssues(true)}>
            Sin coincidencia ({data.issues.length})
          </button>
        )}
      </div>

      {preview && data.preview && (
        <Sheet open title="Vista previa de la importación" onClose={() => setPreview(false)}>
          <Preview data={data} />
          <div className="row gap end">
            <button
              type="button"
              className="button"
              disabled={action.isPending}
              onClick={() => run('cancel', 'Importación cancelada. No se cambió nada.')}
            >
              Cancelar
            </button>
            <button
              type="button"
              className="button primary"
              disabled={action.isPending}
              onClick={() => run('confirm', 'Historial importado.')}
            >
              Confirmar
            </button>
          </div>
        </Sheet>
      )}

      {issues && (
        <Sheet open title="Sin coincidencia" onClose={() => setIssues(false)}>
          <p className="muted small">
            Esto está en Trakt pero no se encontró en el catálogo (TVmaze), así que no se importó.
          </p>
          <ul className="plain-list">
            {data.issues.map((i) => (
              <li key={`${i.kind}:${i.title}:${i.year}`}>
                {withYear(i.title, i.year)}
                {i.kind === 'episode_not_matched' && (
                  <span className="muted small">
                    {' '}
                    · {plural(i.episodes.length, 'episodio', 'episodios')}:{' '}
                    {i.episodes.slice(0, 10).join(', ')}
                    {i.episodes.length > 10 ? '…' : ''}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </Sheet>
      )}
    </>
  );
}

function Status({ data }: { data: Import }) {
  switch (data.status) {
    case 'running':
      return (
        <p className="muted small">
          {data.listing || data.showsTotal === 0
            ? 'Importando… leyendo tu historial de Trakt.'
            : `Importando… ${data.showsDone} de ${plural(data.showsTotal, 'serie', 'series')}.`}{' '}
          No cambia nada hasta que confirmes.
        </p>
      );
    case 'ready':
      return (
        <p className="muted small">
          La importación está lista. Revisala y confirmala: hasta entonces no cambia nada.
        </p>
      );
    case 'cancelled':
      return <p className="muted small">Cancelaste la importación del historial.</p>;
    case 'failed':
      return <p className="muted small">La importación no se pudo completar.</p>;
    default:
      return null;
  }
}

function Preview({ data }: { data: Import }) {
  const p = data.preview!;
  const newShows = p.matched.filter((m) => !m.tracked).length;
  const newEpisodes = p.matched.reduce((n, m) => n + m.newEpisodes, 0);
  return (
    <>
      <p>
        Se agregan {plural(newShows, 'serie', 'series')} como “Viendo” y{' '}
        {plural(newEpisodes, 'episodio visto', 'episodios vistos')}. Lo que ya tenías en la app no
        cambia.
      </p>
      {p.toSend > 0 && (
        <p className="muted small">
          {plural(p.toSend, 'episodio visto', 'episodios vistos')} en la app no{' '}
          {p.toSend === 1 ? 'está' : 'están'} en Trakt: se van a enviar a Trakt cuando se active el
          envío.
        </p>
      )}
      {(p.notMatched.length > 0 || p.episodesNotMatched > 0) && (
        <p className="muted small">
          Sin coincidencia en el catálogo: {plural(p.notMatched.length, 'serie', 'series')} y{' '}
          {plural(p.episodesNotMatched, 'episodio', 'episodios')} (especiales incluidos). No se
          importan.
        </p>
      )}
      <h3 className="section-title">Series encontradas ({p.matched.length})</h3>
      <ul className="plain-list">
        {p.matched.map((m) => (
          <li key={m.showId}>
            {m.name}{' '}
            <span className="muted small">
              · {plural(m.episodes, 'visto', 'vistos')}
              {m.newEpisodes < m.episodes ? `, ${m.newEpisodes} nuevos` : ''}
              {m.tracked ? ' · ya la seguís' : ''}
            </span>
          </li>
        ))}
      </ul>
      {p.notMatched.length > 0 && (
        <>
          <h3 className="section-title">Sin coincidencia ({p.notMatched.length})</h3>
          <ul className="plain-list">
            {p.notMatched.map((n) => (
              <li key={`${n.title}:${n.year}`}>{withYear(n.title, n.year)}</li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
