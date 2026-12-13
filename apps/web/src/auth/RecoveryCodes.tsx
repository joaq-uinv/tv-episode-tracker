import { useState } from 'react';

/** The 10 recovery codes, shown once after the first passkey (spec FR-2). */
export function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [copied, setCopied] = useState<string | null>(null);
  return (
    <main className="signin">
      <h1>Códigos de recuperación</h1>
      <p>
        Guardalos en un lugar seguro. Cada uno sirve una sola vez para entrar si perdés tus
        passkeys. No los vas a volver a ver.
      </p>
      <ol className="codes">
        {codes.map((c) => (
          <li key={c}>
            <code>{c}</code>
          </li>
        ))}
      </ol>
      <button
        type="button"
        className="button"
        onClick={() =>
          void navigator.clipboard
            .writeText(codes.join('\n'))
            .then(() => setCopied('Copiados.'))
            .catch(() => setCopied('No se pudo copiar; anotalos a mano.'))
        }
      >
        Copiar
      </button>
      {copied && (
        <p role="status" className="muted small">
          {copied}
        </p>
      )}
      <button type="button" className="button primary wide" onClick={onDone}>
        Ya los guardé
      </button>
    </main>
  );
}
