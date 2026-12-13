import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createBrowserRouter, NavLink, Outlet, RouterProvider } from 'react-router';
import { isUnauthorized } from './api/client';
import { dropSession, keys, useMe } from './api/hooks';
import { SignIn } from './auth/SignIn';
import { OfflineBanner } from './components/OfflineBanner';
import { SnackbarProvider } from './components/Snackbar';
import { LoadError, Loading } from './components/States';
import { Ajustes } from './screens/Ajustes';
import { MisSeries } from './screens/MisSeries';
import { Pendientes } from './screens/Pendientes';
import { Proximos } from './screens/Proximos';
import { ShowDetail } from './screens/ShowDetail';

const TABS = [
  { to: '/', label: 'Pendientes', end: true },
  { to: '/proximos', label: 'Próximos', end: false },
  { to: '/series', label: 'Mis series', end: false },
  { to: '/ajustes', label: 'Ajustes', end: false },
] as const;

/** Tab bar on mobile, left rail on desktop (design §2). */
function Layout() {
  return (
    <div className="app">
      <main className="screen">
        <OfflineBanner />
        <Outlet />
      </main>
      <nav className="tabbar" aria-label="Secciones">
        {TABS.map((t) => (
          <NavLink key={t.to} to={t.to} end={t.end} className="tab">
            {t.label}
          </NavLink>
        ))}
      </nav>
    </div>
  );
}

function NotFound() {
  return (
    <div className="empty">
      <span className="muted">No encontramos esa página.</span>
      <NavLink to="/">Ir a Pendientes</NavLink>
    </div>
  );
}

/** Shows the sign-in screen until /api/me answers (spec FR-1). */
function AuthGate() {
  const me = useMe();
  if (me.isPending) return <Loading />;
  if (me.isError) {
    if (isUnauthorized(me.error)) return <SignIn />;
    return <LoadError error={me.error} retry={() => void me.refetch()} />;
  }
  return <Layout />;
}

export const routes = [
  {
    element: <AuthGate />,
    children: [
      { index: true, element: <Pendientes /> },
      { path: 'proximos', element: <Proximos /> },
      { path: 'series', element: <MisSeries /> },
      { path: 'series/:id', element: <ShowDetail /> },
      { path: 'ajustes', element: <Ajustes /> },
      { path: '*', element: <NotFound /> },
    ],
  },
];

/** A 401 from any request means the session ended: back to sign-in (spec FR-1). */
export function makeQueryClient() {
  const qc: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        if (isUnauthorized(error) && query.queryKey[0] !== keys.me[0]) dropSession(qc);
      },
    }),
    mutationCache: new MutationCache({
      onError: (error) => {
        if (isUnauthorized(error)) dropSession(qc);
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: (count, error) => !isUnauthorized(error) && count < 2,
        // Offline, still ask once: the service worker answers from its cache (FR-26).
        networkMode: 'offlineFirst',
      },
      // Writes are never queued offline (FR-26: marking needs a connection;
      // the queue is FR-27, phase 3): they fail at once and roll back.
      mutations: { networkMode: 'always' },
    },
  });
  return qc;
}

const router = createBrowserRouter(routes);
const queryClient = makeQueryClient();

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <SnackbarProvider>
        <RouterProvider router={router} />
      </SnackbarProvider>
    </QueryClientProvider>
  );
}
