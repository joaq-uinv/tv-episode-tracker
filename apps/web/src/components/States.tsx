import { ApiError } from '../api/client';

export function Loading() {
  return (
    <p className="muted center" role="status">
      Cargando…
    </p>
  );
}

export function LoadError({ error, retry }: { error: unknown; retry: () => void }) {
  const offline = typeof navigator !== 'undefined' && !navigator.onLine;
  const text = offline
    ? 'Sin conexión.'
    : error instanceof ApiError && error.status === 503
      ? 'El catálogo no responde. Probá en un rato.'
      : 'No se pudo cargar.';
  return (
    <div className="center stack">
      <p className="muted">{text}</p>
      <button type="button" className="button" onClick={retry}>
        Reintentar
      </button>
    </div>
  );
}
