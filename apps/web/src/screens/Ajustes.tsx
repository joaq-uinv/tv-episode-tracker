import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, ApiError } from '../api/client';
import { keys, useLogout, useMe, usePasskeys } from '../api/hooks';
import type { PasskeySummary } from '../api/types';
import { authErrorMessage, registerPasskey } from '../auth/passkeys';
import { Sheet } from '../components/Sheet';
import { useSnackbar } from '../components/Snackbar';
import { LoadError, Loading } from '../components/States';
import { airDateLabel } from '../lib/format';

/**
 * Ajustes, first cut (design §3.5 "Cuenta"): name, time zone, passkeys
 * (add / revoke), recovery codes left, and sign out. Quiet Hours and the
 * Weekly Digest arrive with their settings endpoint.
 */
export function Ajustes() {
  const me = useMe();
  const passkeys = usePasskeys();
  const qc = useQueryClient();
  const snack = useSnackbar();
  const logout = useLogout();
  const [revoking, setRevoking] = useState<PasskeySummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timeZone = me.data?.timeZone ?? 'America/Argentina/Buenos_Aires';

  const add = useMutation({
    mutationFn: () => registerPasskey(),
    onSuccess: () => snack({ text: 'Passkey agregada.' }),
    onError: (e) =>
      setError(
        e instanceof ApiError && e.status === 409
          ? 'Esa passkey ya está registrada.'
          : authErrorMessage(e),
      ),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.passkeys }),
  });
  const revoke = useMutation({
    mutationFn: (id: string) =>
      api(`/auth/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSuccess: () => snack({ text: 'Passkey revocada.' }),
    onError: () => setError('No se pudo revocar la passkey.'),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.passkeys }),
  });

  return (
    <>
      <header className="screen-header">
        <h1>Ajustes</h1>
      </header>

      <section className="group" aria-labelledby="cuenta">
        <h2 id="cuenta" className="section-title">
          Cuenta
        </h2>
        {me.data && (
          <dl className="facts">
            <dt>Nombre</dt>
            <dd>{me.data.displayName}</dd>
            <dt>Zona horaria</dt>
            <dd>{me.data.timeZone}</dd>
            <dt>Códigos de recuperación</dt>
            <dd>{me.data.recoveryCodesLeft} sin usar</dd>
          </dl>
        )}
      </section>

      <section className="group" aria-labelledby="passkeys">
        <h2 id="passkeys" className="section-title">
          Passkeys
        </h2>
        {passkeys.isPending && <Loading />}
        {passkeys.isError && (
          <LoadError error={passkeys.error} retry={() => void passkeys.refetch()} />
        )}
        <ul className="cards">
          {passkeys.data?.map((p) => (
            <li key={p.id} className="card row">
              <span className="card-text">
                <span className="title">{p.nickname ?? 'Passkey'}</span>
                <span className="muted small">
                  Creada {airDateLabel({ airedAt: p.createdAt, airPrecision: 'date' }, timeZone)}
                  {p.lastUsedAt !== null &&
                    ` · usada ${airDateLabel({ airedAt: p.lastUsedAt, airPrecision: 'date' }, timeZone)}`}
                </span>
              </span>
              <button type="button" className="button" onClick={() => setRevoking(p)}>
                Revocar
              </button>
            </li>
          ))}
        </ul>
        <button
          type="button"
          className="button"
          disabled={add.isPending}
          onClick={() => {
            setError(null);
            add.mutate();
          }}
        >
          Agregar passkey
        </button>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </section>

      <section className="group">
        <button
          type="button"
          className="button wide danger"
          disabled={logout.isPending}
          onClick={() => logout.mutate()}
        >
          Cerrar sesión
        </button>
      </section>

      {revoking && (
        <Sheet open title="¿Revocar esta passkey?" onClose={() => setRevoking(null)}>
          <p className="muted">
            {passkeys.data?.length === 1
              ? 'Es tu única passkey: después solo vas a poder entrar con un código de recuperación.'
              : 'Ese dispositivo ya no va a poder entrar.'}
          </p>
          <div className="row gap end">
            <button type="button" className="button" onClick={() => setRevoking(null)}>
              Cancelar
            </button>
            <button
              type="button"
              className="button danger"
              onClick={() => {
                setError(null);
                revoke.mutate(revoking.id);
                setRevoking(null);
              }}
            >
              Revocar
            </button>
          </div>
        </Sheet>
      )}
    </>
  );
}
