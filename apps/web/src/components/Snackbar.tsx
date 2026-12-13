import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';

interface Snack {
  id: number;
  text: string;
  action?: { label: string; run: () => void };
}

const SnackContext = createContext<(snack: Omit<Snack, 'id'>) => void>(() => {});

/** Shows one message at a time for 5 s, with an optional action (design §3.1). */
export function SnackbarProvider({ children }: { children: ReactNode }) {
  const [snack, setSnack] = useState<Snack | null>(null);
  const show = useCallback((s: Omit<Snack, 'id'>) => setSnack({ ...s, id: Date.now() }), []);
  useEffect(() => {
    if (!snack) return;
    const timer = setTimeout(() => setSnack(null), 5000);
    return () => clearTimeout(timer);
  }, [snack]);
  return (
    <SnackContext.Provider value={show}>
      {children}
      <div className="snackbar-slot" role="status" aria-live="polite">
        {snack && (
          <div className="snackbar" key={snack.id}>
            <span>{snack.text}</span>
            {snack.action && (
              <button
                type="button"
                onClick={() => {
                  snack.action!.run();
                  setSnack(null);
                }}
              >
                {snack.action.label}
              </button>
            )}
          </div>
        )}
      </div>
    </SnackContext.Provider>
  );
}

export const useSnackbar = () => useContext(SnackContext);
