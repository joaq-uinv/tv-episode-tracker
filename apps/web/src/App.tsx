import { useState } from 'react';

// Phase 0 shell: navigation and theming only. Screens arrive in Phase 1c
// (docs/design.md §3).
const TABS = [
  { id: 'pendientes', label: 'Pendientes' },
  { id: 'proximos', label: 'Próximos' },
  { id: 'series', label: 'Mis series' },
  { id: 'ajustes', label: 'Ajustes' },
] as const;

type TabId = (typeof TABS)[number]['id'];

export function App() {
  const [tab, setTab] = useState<TabId>('pendientes');
  const current = TABS.find((t) => t.id === tab) ?? TABS[0];

  return (
    <div className="app">
      <main className="screen">
        <h1>{current.label}</h1>
        <p className="muted">Pantalla en construcción.</p>
      </main>
      <nav className="tabbar" aria-label="Secciones">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            className="tab"
            aria-current={t.id === tab ? 'page' : undefined}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </nav>
    </div>
  );
}
