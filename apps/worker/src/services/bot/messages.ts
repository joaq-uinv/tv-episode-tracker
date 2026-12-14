/** Bot texts in es-AR (docs/design.md §4). Plain text: no parse_mode, so names need no escaping. */

export function episodeCode(ep: { season: number; number: number; isSpecial: boolean }) {
  const pad = (n: number) => String(n).padStart(2, '0');
  return ep.isSpecial ? `Especial ${ep.number}` : `S${pad(ep.season)}E${pad(ep.number)}`;
}

export function episodeLine(ep: {
  season: number;
  number: number;
  isSpecial: boolean;
  name: string | null;
}) {
  return ep.name ? `${episodeCode(ep)} · "${ep.name}"` : episodeCode(ep);
}

export const TEXT = {
  unlinked:
    'Este bot es privado. Si tenés cuenta, generá un código en Ajustes → Telegram y enviá /link CODIGO.',
  privateOnly: 'Este bot funciona solo en chats privados.',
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
    'Para la cuenta, las passkeys o desvincular este chat, usá la app (Ajustes).',
  ].join('\n'),
  forgedButton: 'Ese botón ya no es válido.',
  notTracked: 'Esa serie ya no está en tus series.',
  episodeGone: 'Ese capítulo ya no está en el catálogo.',
};
