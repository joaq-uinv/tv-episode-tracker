import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { api, ApiError } from '../api/client';
import { keys, useMe, useTraktLink, useUnlinkTrakt } from '../api/hooks';
import { Sheet } from '../components/Sheet';
import { useSnackbar } from '../components/Snackbar';
import { dateLabel } from '../lib/format';
import { TraktImport } from './TraktImport';

/** What the Worker's callback did (`/ajustes?trakt=…`), in words. */
const RESULTS: Record<string, string> = {
  linked: 'Trakt vinculado.',
  reconnected: 'Trakt reconectado.',
  denied: 'Cancelaste la autorización en Trakt.',
  expired: 'El pedido a Trakt venció o ya se usó. Probá de nuevo.',
  other_account:
    'Esa es otra cuenta de Trakt. Para usarla, desvinculá primero la que está conectada.',
  session:
    'Al volver de Trakt no se encontró tu sesión. Probá de nuevo desde el navegador donde entraste.',
  error: 'No se pudo vincular Trakt. Probá de nuevo.',
};

/**
 * Ajustes → Trakt (design §3.5, spec FR-60): link with Trakt's sign-in
 * (PKCE, done by the Worker), reconnect after a refused refresh, unlink,
 * and the import with its preview (TraktImport). The last sync arrives with
 * the pull slice.
 */
export function TraktSettings() {
  const qc = useQueryClient();
  const me = useMe();
  const link = useTraktLink();
  const unlink = useUnlinkTrakt();
  const snack = useSnackbar();
  const [search, setSearch] = useSearchParams();
  const [confirm, setConfirm] = useState(false);

  // Back from Trakt: say what happened once, then drop it from the URL.
  const result = search.get('trakt');
  useEffect(() => {
    if (result === null) return;
    snack({ text: Object.hasOwn(RESULTS, result) ? RESULTS[result]! : RESULTS.error! });
    void qc.invalidateQueries({ queryKey: keys.trakt });
    const next = new URLSearchParams(search);
    next.delete('trakt');
    setSearch(next, { replace: true });
  }, [result, search, setSearch, snack, qc]);

  const start = useMutation({
    mutationFn: () => api<{ url: string }>('/trakt/oauth/start', { body: {} }),
    onSuccess: ({ url }) => window.location.assign(url),
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) {
        void qc.invalidateQueries({ queryKey: keys.trakt });
        return;
      }
      snack({
        text:
          e instanceof ApiError && e.status === 429
            ? 'Demasiados intentos. Esperá unos minutos.'
            : 'No se pudo abrir Trakt. Probá de nuevo.',
      });
    },
  });

  if (!link.data && link.isError) {
    return (
      <button type="button" className="button" onClick={() => void link.refetch()}>
        Reintentar
      </button>
    );
  }
  if (!link.data) return null;
  const unlinkButton = (
    <>
      <button type="button" className="button danger" onClick={() => setConfirm(true)}>
        Desvincular
      </button>
      {confirm && (
        <Sheet open title="¿Desvincular Trakt?" onClose={() => setConfirm(false)}>
          <p className="muted">
            La app deja de sincronizar con tu cuenta de Trakt. No se borra nada: ni tu historial en
            Trakt ni lo que marcaste acá.
          </p>
          <div className="row gap end">
            <button type="button" className="button" onClick={() => setConfirm(false)}>
              Cancelar
            </button>
            <button
              type="button"
              className="button danger"
              onClick={() => {
                unlink.mutate(undefined, {
                  onSuccess: ({ revoked }) =>
                    snack({
                      text: revoked
                        ? 'Trakt desvinculado.'
                        : 'Trakt desvinculado. No se pudo avisar a Trakt: podés quitar la app desde tu cuenta de Trakt, en Connected apps.',
                    }),
                  onError: () => snack({ text: 'No se pudo desvincular. Probá de nuevo.' }),
                });
                setConfirm(false);
              }}
            >
              Desvincular
            </button>
          </div>
        </Sheet>
      )}
    </>
  );

  if (!link.data.available) {
    return (
      <>
        <p className="muted small">Trakt todavía no está configurado en el servidor.</p>
        {link.data.linked && unlinkButton}
      </>
    );
  }

  if (link.data.linked && link.data.status === 'needs_relink') {
    return (
      <>
        <p>⚠️ Hay que volver a conectar Trakt</p>
        <p className="muted small">
          Trakt no aceptó renovar el acceso de @{link.data.username}. Lo que marques mientras tanto
          se envía cuando reconectes.
        </p>
        <div className="row gap">
          <button
            type="button"
            className="button primary"
            disabled={start.isPending}
            onClick={() => start.mutate()}
          >
            Reconectar
          </button>
          {unlinkButton}
        </div>
        <TraktImport canStart={false} />
      </>
    );
  }

  if (link.data.linked) {
    return (
      <>
        <p>
          ✅ Conectado como @{link.data.username}
          {link.data.linkedAt !== null &&
            ` desde el ${dateLabel(link.data.linkedAt, me.data?.timeZone ?? 'UTC')}`}
        </p>
        <TraktImport canStart />
        {unlinkButton}
      </>
    );
  }

  return (
    <>
      <p className="muted small">
        Conectá tu cuenta de Trakt para sincronizar lo que ves. Con una cuenta gratis de Trakt se
        puede tener una sola app conectada a la vez.
      </p>
      <button
        type="button"
        className="button"
        disabled={start.isPending}
        onClick={() => start.mutate()}
      >
        Vincular
      </button>
    </>
  );
}
