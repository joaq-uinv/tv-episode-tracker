import { QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { vi } from 'vitest';
import { makeQueryClient, routes } from '../App';
import { SnackbarProvider } from '../components/Snackbar';

export interface Call {
  method: string;
  path: string;
  body: unknown;
}

type Answer = { status: number; body?: unknown } | undefined;
type Handler = (call: Call) => Answer | Promise<Answer>;

/**
 * Renders the app at `path` against a fake /api: `handler` answers each
 * request (unknown ones get 404), and every request is recorded.
 */
export function renderApp(path: string, handler: Handler) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const call: Call = {
        method: init.method ?? 'GET',
        path: input.replace(/^\/api/, ''),
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      const answer = (await handler(call)) ?? { status: 404, body: { error: 'not_found' } };
      return answer.status === 204
        ? new Response(null, { status: 204 })
        : Response.json(answer.body ?? {}, { status: answer.status });
    }),
  );
  const qc = makeQueryClient();
  const defaults = qc.getDefaultOptions();
  qc.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, retry: false } });
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <QueryClientProvider client={qc}>
      <SnackbarProvider>
        <RouterProvider router={router} />
      </SnackbarProvider>
    </QueryClientProvider>,
  );
  return { calls, router };
}

export const ME = {
  status: 200,
  body: {
    displayName: 'Owner',
    timeZone: 'America/Argentina/Buenos_Aires',
    locale: 'es-AR',
    recoveryCodesLeft: 10,
    isOwner: true,
  },
};
