import { useQuery } from '@tanstack/react-query';
import { AlertCircle, Loader2 } from 'lucide-react';
import { BrowserRouter, Link, Route, Routes } from 'react-router';
import { Button } from '@/components/ui/button';
import { AppLayout } from '@/components/app-layout';
import { DeploymentPage } from '@/components/deployment-page';
import { AlertsPage } from '@/components/alerts-page';
import { ExternalRoutesPage } from '@/components/external-routes-page';
import { ServicesPage } from '@/components/services-page';
import { LoginPage } from '@/components/login-page';
import { ProjectPage } from '@/components/project-page';
import { ProjectsPage } from '@/components/projects-page';
import { api, errorMessage } from '@/lib/api';

// Sin sesión: solo el login (en cualquier URL; tras entrar se muestra la página pedida).
// Con sesión: rutas con URL propia para poder recargar, usar "atrás" y compartir enlaces.
export function App() {
  const me = useQuery({ queryKey: ['me'], queryFn: api.me });

  if (me.isPending) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Loader2 className="text-muted-foreground animate-spin" aria-label="Cargando" />
      </div>
    );
  }

  if (me.isError) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 p-4 text-center">
        <AlertCircle className="text-destructive size-8" />
        <p>{errorMessage(me.error)}</p>
        <Button variant="outline" onClick={() => me.refetch()}>
          Reintentar
        </Button>
      </div>
    );
  }

  if (!me.data) return <LoginPage />;

  return (
    <BrowserRouter>
      <Routes>
        <Route element={<AppLayout session={me.data} />}>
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
  );
}

function NotFound() {
  return (
    <div className="flex flex-col items-center gap-3 py-16 text-center">
      <p className="text-lg font-medium">Página no encontrada</p>
      <Button variant="outline" asChild>
        <Link to="/">Volver a proyectos</Link>
      </Button>
    </div>
  );
}
