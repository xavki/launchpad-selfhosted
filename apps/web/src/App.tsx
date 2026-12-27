import { tr } from '@launchpad/shared';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, Loader2 } from 'lucide-react';
import { BrowserRouter, Link, Route, Routes } from 'react-router';
import type { SessionInfo } from '@launchpad/shared';
import { Button } from '@/components/ui/button';
import { AppLayout } from '@/components/app-layout';
import { DeploymentPage } from '@/components/deployment-page';
import { AlertsPage } from '@/components/alerts-page';
import { ExternalRoutesPage } from '@/components/external-routes-page';
import { ServicesPage } from '@/components/services-page';
import { LoginPage, SessionExpiredDialog } from '@/components/login-page';
import { PageHeading } from '@/components/page-heading';
import { ProjectPage } from '@/components/project-page';
import { ProjectsPage } from '@/components/projects-page';
import { api, errorMessage } from '@/lib/api';

// Sin sesión: solo el login (en cualquier URL; tras entrar se muestra la página pedida).
// Con sesión: rutas con URL propia para poder recargar, usar "atrás" y compartir enlaces.
export function App() {
  const me = useQuery({ queryKey: ['me'], queryFn: api.me });

  // La última sesión abierta. Si caduca con el panel abierto (['me'] pasa a null), el panel sigue montado y
  // se pide la contraseña encima: así no se pierde un formulario a medias. Solo se olvida al cerrar sesión.
  const [session, setSession] = useState<SessionInfo | null>(null);
  if (me.data && me.data !== session) setSession(me.data);

  if (session) {
    return (
      <>
        <BrowserRouter>
          <Routes>
            <Route element={<AppLayout session={session} onLogout={() => setSession(null)} />}>
              <Route index element={<ProjectsPage />} />
              <Route path="projects/:id" element={<ProjectPage />} />
              <Route path="deployments/:id" element={<DeploymentPage />} />
              <Route path="alerts" element={<AlertsPage />} />
              <Route path="server" element={<ServicesPage />} />
              <Route path="external-routes" element={<ExternalRoutesPage />} />
              <Route path="*" element={<NotFound />} />
            </Route>
          </Routes>
        </BrowserRouter>
        <SessionExpiredDialog open={me.data === null} username={session.username} />
      </>
    );
  }

  // null es una respuesta válida («sin sesión»); undefined, que todavía no se sabe.
  if (me.data === null) return <LoginPage />;

  if (me.isError) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-3 p-4 text-center">
        <AlertCircle className="text-destructive size-8" />
        <p role="alert">{errorMessage(me.error)}</p>
        <Button variant="outline" onClick={() => me.refetch()}>
          {tr('Reintentar', 'Retry')}
        </Button>
      </main>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center">
      <Loader2
        className="text-muted-foreground animate-spin"
        aria-label={tr('Cargando', 'Loading')}
      />
    </div>
  );
}

function NotFound() {
  return (
    <div className="flex flex-col items-center gap-3 py-16 text-center">
      <PageHeading title={tr('Página no encontrada', 'Page not found')} />
      <Button variant="outline" asChild>
        <Link to="/">{tr('Volver a proyectos', 'Back to projects')}</Link>
      </Button>
    </div>
  );
}
