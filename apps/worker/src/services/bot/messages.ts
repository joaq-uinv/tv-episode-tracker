import type { ShowStatus } from '@tet/shared';

/** Bot texts in es-AR (docs/design.md §4). Plain text: no parse_mode, so names need no escaping. */

export function episodeCode(ep: { season: number; number: number; isSpecial: boolean }) {
  const pad = (n: number) => String(n).padStart(2, '0');
  return ep.isSpecial ? `Especial ${ep.number}` : `S${pad(ep.season)}E${pad(ep.number)}`;
}

/** Cuts text to `max` characters (by code point), ending in "…". */
export function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

export function episodeLine(
  ep: { season: number; number: number; isSpecial: boolean; name: string | null },
  maxName = 80,
) {
  return ep.name ? `${episodeCode(ep)} · "${clip(ep.name, maxName)}"` : episodeCode(ep);
}

/** Show Status labels, as in the PWA (design §3.3). */
export const STATUS_LABEL: Record<ShowStatus, string> = {
  watching: 'Viendo',
  plan_to_watch: 'Quiero ver',
  paused: 'Pausada',
  dropped: 'Abandonada',
};
export const STATUS_TAB_LABEL: Record<ShowStatus, string> = {
  watching: 'Viendo',
  plan_to_watch: 'Quiero ver',
  paused: 'Pausadas',
  dropped: 'Abandonadas',
};

export const TEXT = {
  unlinked:
    'Este bot es privado. Si tenés cuenta, generá un código en Ajustes → Telegram y enviá /link CODIGO.',
  linkUsage: 'Enviá /link seguido del código que ves en Ajustes → Telegram.',
  linked:
    '✅ Listo: este chat quedó vinculado. Acá te van a llegar los avisos de capítulos nuevos.',
  linkInvalid:
    'Ese código no sirve: puede haber vencido (dura 10 minutos) o ya se usó. Generá otro en Ajustes → Telegram.',
  chatTaken: 'Este chat ya está vinculado a otra cuenta.',
  tooManyTries: 'Demasiados intentos. Probá de nuevo en unos minutos.',
  help: [
    'Te aviso cuando sale un capítulo de las series que estás viendo, y desde el aviso lo marcás como visto.',
    '',
    '/next: el próximo capítulo de cada serie',
    '/backlog: lo que tenés pendiente',
    '/upcoming: lo que sale en los próximos 14 días',
    '/search título: buscar una serie y agregarla',
    '/shows: tus series por estado',
    '/help: esta ayuda',
    '',
    'Para la cuenta, las passkeys o desvincular este chat, usá la app (Ajustes).',
  ].join('\n'),
  nextEmpty: 'No tenés capítulos pendientes en las series que estás viendo. 🎉',
  backlogEmpty: 'No tenés capítulos pendientes. 🎉',
  upcomingEmpty: 'No sale nada de tus series en los próximos 14 días.',
  showsEmpty: 'Todavía no tenés series. Buscá una con /search título.',
  searchUsage: 'Escribí /search seguido del título, por ejemplo: /search el faro',
  searchEmpty: 'No encontré series con ese título.',
  searchFailed: 'No pude buscar ahora. Probá de nuevo en un rato.',
  tooManySearches: 'Demasiadas búsquedas seguidas. Probá de nuevo en un minuto.',
  showGone: 'Esa serie ya no está en el catálogo.',
  tryAgain: 'No pude hacerlo ahora. Probá de nuevo en un rato.',
  forgedButton: 'Ese botón ya no es válido.',
  notTracked: 'Esa serie ya no está en tus series.',
  episodeGone: 'Ese capítulo ya no está en el catálogo.',
  notAiredYet: 'Ese capítulo todavía no salió.',
  alertGone: 'Ese aviso ya no tiene capítulos para mostrar.',
};
