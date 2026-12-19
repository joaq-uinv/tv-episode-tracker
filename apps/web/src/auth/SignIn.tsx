import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { forgetUserData, keys } from '../api/hooks';
import { clearOfflineCache } from '../api/offlineCache';
import {
  authErrorMessage,
  bootstrapErrorMessage,
  registerPasskey,
  signInWithPasskey,
  signInWithRecoveryCode,
} from './passkeys';
import { RecoveryCodes } from './RecoveryCodes';

type Mode = 'passkey' | 'recovery' | 'bootstrap';

/** Sign-in screen (design §3.6). */
export function SignIn() {
  const qc = useQueryClient();
  const [mode, setMode] = useState<Mode>('passkey');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [token, setToken] = useState('');
  const [name, setName] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);

  // Nothing cached for a previous User may be shown to the next one.
  useEffect(() => void forgetUserData(qc), [qc]);
  const done = () => {
    void forgetUserData(qc)
      .then(() => qc.invalidateQueries({ queryKey: keys.me }))
      // Once more, in case a previous User's late answer reached the
      // service worker cache after the first delete.
      .then(clearOfflineCache);
  };

  async function run(action: () => Promise<void>, message = authErrorMessage) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  if (codes) return <RecoveryCodes codes={codes} onDone={done} />;

  return (
    <main className="signin">
      <h1>Episodios</h1>
      <p className="muted">Tus series, lo que te falta ver y lo que viene.</p>

      {mode === 'passkey' && (
        <>
          <button
            type="button"
            className="button primary wide"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await signInWithPasskey();
                done();
              })
            }
          >
            Ingresar con passkey
          </button>
          <button type="button" className="link" onClick={() => setMode('recovery')}>
            Usar código de recuperación
          </button>
          <button type="button" className="link subtle" onClick={() => setMode('bootstrap')}>
            Primera vez: configurar la cuenta
          </button>
        </>
      )}

      {mode === 'recovery' && (
        <form
          className="stack"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void run(async () => {
              await signInWithRecoveryCode(code);
              done();
            });
          }}
        >
          <label className="field">
            Código de recuperación
            <input
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoComplete="one-time-code"
              autoCapitalize="characters"
              placeholder="XXXX-XXXX-XXXX"
              required
            />
          </label>
          <button type="submit" className="button primary wide" disabled={busy}>
            Ingresar
          </button>
          <button type="button" className="link" onClick={() => setMode('passkey')}>
            Volver
          </button>
        </form>
      )}

      {mode === 'bootstrap' && (
        <form
          className="stack"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void run(async () => {
              const recovery = await registerPasskey({
                bootstrapToken: token.trim(),
                ...(name.trim() ? { displayName: name.trim() } : {}),
              });
              if (recovery) setCodes(recovery);
              else done();
            }, bootstrapErrorMessage);
          }}
        >
          <label className="field">
            Tu nombre
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={64} />
          </label>
          <label className="field">
            Token de configuración
            <input
              value={token}
              onChange={(e) => setToken(e.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              required
            />
          </label>
          <button type="submit" className="button primary wide" disabled={busy}>
            Crear passkey
          </button>
          <button type="button" className="link" onClick={() => setMode('passkey')}>
            Volver
          </button>
        </form>
      )}

      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </main>
  );
}
