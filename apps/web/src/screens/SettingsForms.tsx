import { useState, type FormEvent } from 'react';
import { useUpdateSettings } from '../api/hooks';
import type { Me, SettingsPatch } from '../api/types';
import { useSnackbar } from '../components/Snackbar';

/** Zones offered in Ajustes; the User's current one is always listed. */
function zones(current: string): string[] {
  const all =
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return all.includes(current) ? all : [current, ...all];
}

function useSave() {
  const update = useUpdateSettings();
  const snack = useSnackbar();
  const save = (patch: SettingsPatch, done?: string) =>
    update.mutate(patch, {
      onSuccess: () => done && snack({ text: done }),
      onError: () => snack({ text: 'No se pudo guardar. Probá de nuevo.' }),
    });
  return { save, pending: update.isPending };
}

/** Time zone picker (design §3.5 "Cuenta"); times across the app follow it. */
export function TimeZoneField({ me }: { me: Me }) {
  const { save, pending } = useSave();
  return (
    <label className="field">
      Zona horaria
      <select
        value={me.timeZone}
        disabled={pending}
        onChange={(e) => save({ timeZone: e.target.value }, 'Zona horaria guardada.')}
      >
        {zones(me.timeZone).map((z) => (
          <option key={z} value={z}>
            {z.replaceAll('_', ' ')}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * Quiet Hours (FR-32) and the Weekly Digest toggle (FR-35). Equal start
 * and end turn Quiet Hours off, which the switch does for the User.
 */
export function NotificationSettings({ me }: { me: Me }) {
  const { save, pending } = useSave();
  const on = me.quietStart !== me.quietEnd;
  const [start, setStart] = useState(on ? me.quietStart : '00:00');
  const [end, setEnd] = useState(on ? me.quietEnd : '08:00');
  const [error, setError] = useState<string | null>(null);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (start === end) {
      setError('El inicio y el fin tienen que ser distintos.');
      return;
    }
    setError(null);
    save({ quietStart: start, quietEnd: end }, 'Horas de silencio guardadas.');
  }

  return (
    <>
      <label className="choice">
        <input
          type="checkbox"
          checked={on}
          disabled={pending}
          onChange={(e) =>
            // Off: an empty window. On: the times in the form (default 00:00–08:00).
            save(
              e.target.checked
                ? { quietStart: start, quietEnd: start === end ? '08:00' : end }
                : { quietStart: '00:00', quietEnd: '00:00' },
            )
          }
        />
        Horas de silencio
      </label>
      {on && (
        <form className="stack" onSubmit={submit}>
          <p className="muted small">
            Los avisos que caigan en este horario llegan juntos cuando termina.
          </p>
          <div className="row gap">
            <label className="field">
              Desde
              <input
                type="time"
                required
                value={start}
                onChange={(e) => setStart(e.target.value)}
              />
            </label>
            <label className="field">
              Hasta
              <input type="time" required value={end} onChange={(e) => setEnd(e.target.value)} />
            </label>
          </div>
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
          <button
            type="submit"
            className="button"
            disabled={pending || (start === me.quietStart && end === me.quietEnd)}
          >
            Guardar horario
          </button>
        </form>
      )}
      <label className="choice">
        <input
          type="checkbox"
          checked={me.digestEnabled}
          disabled={pending}
          onChange={(e) => save({ digestEnabled: e.target.checked })}
        />
        Resumen semanal (lunes 09:00)
      </label>
    </>
  );
}
