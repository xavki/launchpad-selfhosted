import { useMutation, useQueryClient } from '@tanstack/react-query';
import { LogOut, Rocket } from 'lucide-react';
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import type { SessionInfo } from '@launchpad/shared';
import { Button } from '@/components/ui/button';
import { ErrorBoundary } from '@/components/error-boundary';
import { ErrorText } from '@/components/error-text';
import { StaleNotice } from '@/components/stale-notice';
import { ThemeToggle } from '@/components/theme-toggle';
import { api } from '@/lib/api';

const LINKS = [
  { to: '/', label: 'Proyectos' },
  { to: '/server', label: 'Servidor' },
  { to: '/external-routes', label: 'Rutas externas' },
  { to: '/alerts', label: 'Alertas' },
];

// Cabecera y pie comunes a todas las páginas con sesión; cada ruta se pinta en <Outlet />.
export function AppLayout({ session, onLogout }: { session: SessionInfo; onLogout: () => void }) {
  const queryClient = useQueryClient();
  const { pathname } = useLocation();

  const logout = useMutation({
    mutationFn: api.logout,
    // Solo si ha salido bien: enseñar el login con la cookie aún viva sería fingir que se ha cerrado.
    onSuccess: () => {
      // Primero marcamos "sin sesión" (App muestra el login y desmonta estas vistas) y después
      // borramos los datos cacheados. No usamos queryClient.clear(): eliminaría la query ['me']
      // mientras App sigue suscrito a ella y nunca vería el cambio.
      queryClient.setQueryData(['me'], null);
      onLogout();
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'me' });
    },
  });

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        {/* En móvil los enlaces no caben junto al logo: van en una segunda fila (w-full + order-last). */}
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5">
          <Link to="/" className="flex items-center gap-2 font-semibold">
            <Rocket className="size-5" /> Launchpad
          </Link>
          <nav
            aria-label="Principal"
            className="order-last -mx-2 flex w-full flex-wrap gap-1 sm:order-none sm:mx-0 sm:ml-auto sm:w-auto"
          >
            {LINKS.map(({ to, label }) => (
              <Button key={to} variant="ghost" size="sm" className="px-2" asChild>
                <NavLink to={to} end className="aria-[current=page]:bg-accent">
                  {label}
                </NavLink>
              </Button>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-1 sm:ml-0">
            <span className="text-muted-foreground mr-2 hidden text-sm sm:inline">
              {session.username}
            </span>
            <ThemeToggle />
            <Button
              variant="ghost"
              size="icon"
              onClick={() => logout.mutate()}
              disabled={logout.isPending}
              aria-label="Cerrar sesión"
            >
              <LogOut />
            </Button>
          </div>
        </div>
        <ErrorText error={logout.error} className="mx-auto max-w-5xl px-4 pb-2">
          No se pudo cerrar la sesión:{' '}
        </ErrorText>
        <StaleNotice />
      </header>

      {/* tabIndex: aquí va el foco si al cerrar un diálogo ya no existe quien lo abrió. */}
      <main tabIndex={-1} className="mx-auto w-full max-w-5xl flex-1 px-4 py-8 outline-none">
        {/* key: al cambiar de página se vuelve a intentar pintar. */}
        <ErrorBoundary key={pathname}>
          <Outlet />
        </ErrorBoundary>
      </main>

      {__APP_VERSION__ && (
        <footer className="text-muted-foreground mx-auto w-full max-w-5xl px-4 pb-4 text-xs">
          Launchpad {__APP_VERSION__}
        </footer>
      )}
    </div>
  );
}
