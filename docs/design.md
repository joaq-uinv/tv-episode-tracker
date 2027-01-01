# UX & Visual Design — TV Episode Tracker

Status: agreed · Last updated: 2027-01-01
UI copy is Rioplatense Spanish (`es-AR`); examples below are shown in Spanish as they will appear. Interactive mockup: https://claude.ai/artifact/6yHtDpM7XHz5yJezjKoH7L (sources in [`mockup/`](mockup/)).

## 1. Principles

1. **One tap to "Visto"**: the most frequent action is always under the thumb.
2. **What's next, first**: the home screen answers "what can I watch now?".
3. **Calm by default**: no badges or noise except new Episodes; alerts respect Quiet Hours.
4. **Night-friendly**: the dark theme is a first-class citizen.
5. **Settings are boring and safe**: security actions live only in the PWA and ask for confirmation.

## 2. Navigation

Bottom tab bar (mobile) / left rail (desktop ≥ 900 px), 4 tabs:

| Tab | Route | Purpose |
|---|---|---|
| **Pendientes** | `/` | Backlog grouped by Show; Next Episode on top of each group |
| **Próximos** | `/proximos` | Episodes airing in the next 14 days, grouped by day |
| **Mis series** | `/series` | Tracked Shows by Show Status, Completed Shows apart (Finalizadas) + search to add |
| **Ajustes** | `/ajustes` | Account, channels, Trakt, quiet hours, data, system status |

Show detail (`/series/:id`) is pushed over any tab.

## 3. Screens

### 3.1 Pendientes (home)

- Header: "Pendientes" + total count ("12 capítulos").
- One card per Show with Unwatched Aired Episodes, sorted by most recent air time:
  - small poster (2:3, 48 px wide), Show name, "S03E05 · El regreso", relative air time ("hace 2 h"), and "+3 más" if more pending.
  - primary button **✓ Visto** on the right (44×44 min target).
  - tapping the card opens Show detail scrolled to that Episode.
- When marking an Episode with earlier Unwatched Episodes: bottom sheet "¿Marcar también los 4 anteriores?" [Solo este] [Marcar 5].
- After marking: the card advances to the next Episode with a short slide animation; a snackbar "Marcado S03E05 · Deshacer" (5 s).
- Empty state: "Estás al día 🎉 — Mirá lo que viene en Próximos."

### 3.2 Próximos

- Sections by day: "Hoy", "Mañana", "Jueves 11/12"…, times in 24 h ART ("22:00").
- Row: poster, Show, "S02E08", time; Release Batches collapse into "T2 completa · 8 capítulos".
- Episodes with date-only precision show "fecha sin hora".

### 3.3 Mis series

- Segmented control: **Viendo** · **Finalizadas** · **Quiero ver** · **Pausadas** · **Abandonadas** (with counts). **Finalizadas** lists the Completed Shows (spec FR-15), which leave **Viendo** while they are Completed; the segments wrap to a second row on narrow screens; its empty state says "Acá van las series que viste completas y no tienen capítulos por salir.", and an empty **Viendo** whose shows are all Completed says "Estás al día con todas: las encontrás en Finalizadas.". The Show detail hero's "Finalizada" is the Catalog's own status (the show stopped airing), a different thing.
- Grid of posters (3 columns mobile, 6 desktop) with a progress bar (watched / aired) and an unwatched badge.
- Search field on top ("Buscar series para agregar…"): results list with poster, year, network, and an **Agregar** button opening a sheet: status picker + "Ya vi hasta…" (season/episode pickers, optional).
- Long-press / context menu on a poster: change status, quitar.

### 3.4 Detalle de serie

- Hero: background image with gradient, poster, name, network, "En emisión"/"Finalizada", status chip (tap to change).
- Progress: "34 de 40 vistos".
- Seasons as accordions; the season with the Next Episode is expanded. Header shows "8/10" and a "Marcar temporada" action.
- Episode row: checkbox, "E05 · Título", date "12/11/2026 22:00"; Unaired rows dimmed; overflow menu "Marcar hasta aquí".
- "Especiales" accordion at the end, collapsed.

### 3.5 Ajustes

Groups:
1. **Cuenta**: name, time zone (default Buenos Aires), passkeys list (add / revoke), recovery codes (regenerate).
2. **Notificaciones**: channels (Telegram ✓ / Web Push — phase 3), Quiet Hours (from/to), Weekly Digest toggle.
3. **Telegram**: linked status; "Vincular" shows an 8-character code (as "4F2K 9QXA") + "Enviá `/link 4F2K9QXA` a @<bot>", with a deep link `https://t.me/<bot>?start=4F2K9QXA`, and a countdown of its 10 minutes; "Desvincular", confirmed in a sheet that says the chat stops getting alerts and pending ones are dropped (spec FR-42).
4. **Trakt**: "Vincular" when unlinked (with a line that a free Trakt account keeps one connected app), which opens Trakt's sign-in; back in Ajustes a snackbar says how it went (linked, reconnected, cancelled, expired, another Trakt account, no session, error); "Trakt todavía no está configurado en el servidor" until the Owner sets its secrets; "Conectado como @user" with "Desvincular", confirmed in a sheet that says nothing is deleted (and, if Trakt could not be told, how to remove the app there); last sync; "Reimportar"; "Sin coincidencia (3)" → list. While an import runs: "Importando… leyendo tu historial de Trakt." while the list of watched Shows is read, then "Importando… 40 de 120 series", with "Cancelar importación"; then "Ver vista previa" (Shows added as Watching, Episodes added, app marks to send to Trakt, matched Shows and the Not matched list) with "Confirmar" and "Cancelar". After a cancelled first import: "Importar historial". If Trakt refused a token refresh: "Hay que volver a conectar Trakt" with "Reconectar"; changes made meanwhile are sent after it (spec FR-60).
5. **Mis datos**: "Exportar (JSON)", "Borrar cuenta" (red; requires passkey confirmation).
6. **Estado del sistema** (Owner only: neither asked for nor shown for other Users): each scheduled job by its Spanish name ("Actualización del catálogo", …) with "Última pasada completa: hace 2 h" (counted from when that pass started; "nunca" before the first) and, when failing, "Falló N veces seguidas" ("Falló la última vez" for one) plus the last error; then "Avisos en cola", "Bot de Telegram" and "Healthchecks" (Configurado / Sin configurar). Phase 2 adds last Trakt sync and outbox pending.

### 3.6 Sign-in

- Single screen: app name, "Ingresar con passkey" (primary), "Usar código de recuperación" (link).

## 4. Telegram bot design

New Episode Alert:

```
📺 El Faro
S02E05 · "Marea alta"
Salió hoy 23:00

[✅ Visto]  [📋 Pendientes de la serie]
```

Release Batch:

```
📺 Ciudad Norte · 8 capítulos nuevos (T2)
Salió hoy 04:00

S02E01 · "Piloto"
…

[📋 Ver lista]  [✅ Vistos hasta S02E08]
```

`[📋 Ver lista]` edits the message into the Batch's Episodes, each with ✅ or ◻️ (up to 30 lines, then "+N más"), with `[✅ Vistos hasta S02E08]` and `[📂 Ver temporada]`. `[✅ Vistos hasta S02E08]` marks Watched every Aired Episode up to the Batch's last one, earlier seasons included and Specials left out (FR-22), answers "✓ N marcados" (or "Ya estaban vistos") and edits the message to `✅ Vistos hasta S02E08 · Ciudad Norte` + `[📂 Ver temporada]`; if that Episode has been moved to the future meanwhile, the message names the last Aired one marked instead, and if none has Aired it only answers "Ese capítulo todavía no salió". A Batch of Specials only has no "Vistos hasta" button.

`[📋 Pendientes de la serie]` edits the message into the Show's Backlog (FR-24): `📺 El Faro · 4 pendientes`, then its Aired, Unwatched, non-Special Episodes in story order, each `◻️ S02E03 · "Título"` (up to 30 lines, then "+N más en la app"), with `[✅ Vistos hasta S02E05]` (the last one listed, as in the Release Batch list) and `[📂 Ver temporada]` (the first one's season). With none: `✅ No tenés capítulos pendientes de El Faro.` + `[📺 Ver serie]`; a Show no longer Watching says it is in Pausada (or its Show Status) and its Episodes do not count as pending, with `[📺 Ver serie]`; a Show no longer tracked says "Esa serie ya no está en tus series.".

After tapping ✅, the message is edited: `✅ Visto · S02E05` + `[↩️ Desmarcar]`.

Postponement Notice: `⏰ El Faro S02E06 se pospuso para el jueves 18/12 23:00.` ("para hoy 23:00", "para mañana 23:00", or "sin fecha" if it lost its date before the notice went out), no buttons. When the Episode Airs at its new instant it is alerted again. Several Episodes of a Show postponed at once share one notice: `⏰ Ciudad Norte: se pospusieron 3 capítulos`, then one line each (`S02E01 → jueves 18/12 23:00`, up to 10, then "+N más"). A move under an hour is a correction and is not announced.

Weekly Digest (Monday 09:00, User's time zone): `🗓️ Esta semana en tus series:`, then the next 7 days grouped by day as in `/upcoming` (`Hoy:` / `   23:00 · El Faro S02E06`), at most 20 Episodes, then "+N capítulos más en la app."; no buttons. Nothing is sent in a week when nothing airs.

`/next`: one line per Watching show with its Next Episode and a ✅ button. `/search <título>`: up to 5 results, each with [➕ Viendo] [⭐ Quiero ver]. `/shows`: status filter buttons → paginated list (8 per page) → tapping a Show opens it (Show Status buttons and one button per season) → a season page (10 Episodes per page), each Episode a button showing ✅ or ◻️ that toggles it. `/backlog`: up to 12 Shows, 3 Episodes each with the Show's count. `/upcoming`: the next 14 days by day, up to 25 lines. Longer lists end with "+N más en la app".

System problem (to the Owner only, FR-71; held until Quiet Hours end; no buttons):

```
⚠️ Problema del sistema

• Actualización del catálogo: falló 3 veces seguidas.
  CatalogUnavailableError: TVmaze answered 503
```

One line per job failing 3 times or more in a row when it is sent, with its last error (up to 300 characters); nothing is sent if all recovered meanwhile.

Unlinked chat: "Este bot es privado. Si tenés cuenta, generá un código en Ajustes → Telegram y enviá /link CODIGO."

## 5. Visual language

### 5.1 Color tokens

| Token | Light | Dark |
|---|---|---|
| `--bg` | `#F7F7F5` | `#0E0F12` |
| `--surface` | `#FFFFFF` | `#17191E` |
| `--surface-2` | `#EFEFEC` | `#20232A` |
| `--text` | `#15171A` | `#ECEDEF` |
| `--text-muted` | `#5D626B` | `#9AA0AA` |
| `--accent` (actions, "Visto") | `#0B7A5C` | `#34C796` |
| `--accent-contrast` | `#FFFFFF` | `#06231A` |
| `--warn` (postponed, errors) | `#B4540A` | `#F2A25C` |
| `--danger` | `#B3261E` | `#F2817A` |
| `--border` | `#E1E1DC` | `#2A2E36` |

All text/background pairs meet WCAG AA (≥ 4.5:1 for body text).

### 5.2 Typography

System font stack (`-apple-system, "SF Pro Text", "Segoe UI", Roboto, sans-serif`) for native feel on iPhone; tabular numerals for episode codes and times (`font-variant-numeric: tabular-nums`). Scale: 13 / 15 / 17 (body) / 20 / 28.

### 5.3 Shape & spacing

8 px grid; card radius 14 px; posters radius 8 px; tap targets ≥ 44 px; safe-area insets respected (`env(safe-area-inset-*)`) for the tab bar on iPhone.

### 5.4 Motion

150–200 ms ease-out for card advance and sheet; respects `prefers-reduced-motion`.

## 6. Accessibility

- Every icon button has an accessible label ("Marcar S03E05 como visto").
- Watched state conveyed by icon + text, not color only.
- Focus order follows visual order; sheets trap focus; VoiceOver tested on iPhone.

## 7. iPhone specifics

- `manifest.webmanifest`: `display: standalone`, theme colors per scheme, maskable icons, Spanish name "Episodios".
- First-visit banner in Safari explaining "Compartir → Agregar a inicio" (needed for Web Push in phase 3).
- No reliance on Background Sync; refresh on app focus.
