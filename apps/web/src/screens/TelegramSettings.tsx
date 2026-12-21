import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { keys, useMe, useTelegramLink, useUnlinkTelegram } from '../api/hooks';
import type { TelegramLinkCode } from '../api/types';
import { Sheet } from '../components/Sheet';
import { useSnackbar } from '../components/Snackbar';
import { dateLabel } from '../lib/format';

/** "4F2K9QXA" → "4F2K 9QXA", easier to read and type. */
const spaced = (code: string) => `${code.slice(0, 4)} ${code.slice(4)}`;

/**
 * Ajustes → Telegram (design §3.5, spec FR-42): link with a one-time code
 * (10 minutes) sent as /link CODE or through the t.me deep link; unlink.
 */
export function TelegramSettings() {
  const qc = useQueryClient();
  const me = useMe();
  const link = useTelegramLink();
  const unlink = useUnlinkTelegram();
  const snack = useSnackbar();
  const [code, setCode] = useState<TelegramLinkCode | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const create = useMutation({
    mutationFn: () => api<TelegramLinkCode>('/telegram/link-code', { body: {} }),
    onSuccess: (next) => {
      setNow(Date.now());
      setCode(next);
    },
    onError: () => snack({ text: 'No se pudo generar el código. Probá de nuevo.' }),
  });

  // While a code is shown: count down, and notice when the chat gets linked.
  useEffect(() => {
    if (!code) return;
    const timer = setInterval(() => {
      const t = Date.now();
      setNow(t);
      // Stops once the code expires (the Vincular button comes back).
      if (t >= code.expiresAt) {
        setCode(null);
        snack({ text: 'El código venció. Generá otro para vincular.' });
      } else void qc.invalidateQueries({ queryKey: keys.telegram });
    }, 5000);
    return () => clearInterval(timer);
  }, [code, qc, snack]);
  useEffect(() => {
    if (code && link.data?.linked) {
      setCode(null);
      snack({ text: 'Telegram vinculado.' });
    }
  }, [code, link.data?.linked, snack]);

  // A failed background refetch keeps showing the last known state.
  if (!link.data && link.isError) {
    return (
      <button type="button" className="button" onClick={() => void link.refetch()}>
        Reintentar
      </button>
    );
  }
  if (!link.data) return null;
  if (!link.data.available) {
    return <p className="muted small">El bot todavía no está configurado en el servidor.</p>;
  }

  if (link.data.linked) {
    return (
      <>
        <p>
          ✅ Vinculado
          {link.data.linkedAt !== null &&
            ` desde el ${dateLabel(link.data.linkedAt, me.data?.timeZone ?? 'UTC')}`}
        </p>
        <button type="button" className="button danger" onClick={() => setConfirm(true)}>
          Desvincular
        </button>
        {confirm && (
          <Sheet open title="¿Desvincular Telegram?" onClose={() => setConfirm(false)}>
            <p className="muted">
              Ese chat deja de recibir avisos y el bot ya no te va a reconocer. Los avisos que
              estaban por llegar se descartan.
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
                    onSuccess: () => snack({ text: 'Telegram desvinculado.' }),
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
  }

  const left = code ? Math.max(0, Math.ceil((code.expiresAt - now) / 60_000)) : 0;
  if (code && left > 0) {
    return (
      <div className="stack" role="status">
        <p className="link-code tabular">{spaced(code.code)}</p>
        <p className="muted small">
          {code.botUsername ? (
            <>
              Enviá <code>/link {code.code}</code> a @{code.botUsername}
            </>
          ) : (
            <>
              Enviá <code>/link {code.code}</code> al bot
            </>
          )}
          . Vence en {left === 1 ? '1 minuto' : `${left} minutos`}.
        </p>
        {code.deepLink && (
          <a className="button primary" href={code.deepLink} target="_blank" rel="noreferrer">
            Abrir Telegram
          </a>
        )}
      </div>
    );
  }

  return (
    <>
      <p className="muted small">
        Vinculá un chat para recibir avisos y marcar capítulos desde ahí.
      </p>
      <button
        type="button"
        className="button"
        disabled={create.isPending}
        onClick={() => create.mutate()}
      >
        Vincular
      </button>
    </>
  );
}
