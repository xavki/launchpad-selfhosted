import { useMutation, useQueryClient } from '@tanstack/react-query';
import { LogOut, Rocket } from 'lucide-react';
import { Link, Outlet } from 'react-router';
import type { SessionInfo } from '@launchpad/shared';
import { Button } from '@/components/ui/button';
import { ThemeToggle } from '@/components/theme-toggle';
import { api } from '@/lib/api';

// Cabecera común a todas las páginas con sesión; cada ruta se pinta en <Outlet />.
export function AppLayout({ session }: { session: SessionInfo }) {
  const queryClient = useQueryClient();

  const logout = useMutation({
    mutationFn: api.logout,
    onSettled: () => {
      // Primero marcamos "sin sesión" (App muestra el login y desmonta estas vistas) y después
      // borramos los datos cacheados. No usamos queryClient.clear(): eliminaría la query ['me']
      // mientras App sigue suscrito a ella y nunca vería el cambio.
      queryClient.setQueryData(['me'], null);
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'me' });
    },
  });

  return (
    <div className="min-h-screen">
      <header className="border-b">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4">
          <Link to="/" className="flex items-center gap-2 font-semibold">
            <Rocket className="size-5" /> Launchpad
          </Link>
          <div className="flex items-center gap-1">
            <Button variant="ghost" size="sm" asChild>
              <Link to="/server">Servidor</Link>
            </Button>
            <Button variant="ghost" size="sm" asChild>
              <Link to="/external-routes">Rutas externas</Link>
            </Button>
            <Button variant="ghost" size="sm" asChild>
              <Link to="/alerts">Alertas</Link>
            </Button>
            <span className="text-muted-foreground mr-2 hidden text-sm sm:inline">
              {session.username}
            </span>
            <ThemeToggle />
            <Button
              variant="ghost"
              size="icon"
              onClick={() => logout.mutate()}
              aria-label="Cerrar sesión"
            >
              <LogOut />
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-8">
        <Outlet />
      </main>
    </div>
  );
}
