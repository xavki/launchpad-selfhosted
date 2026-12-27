import { getLang } from '@launchpad/shared';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './App';
import { ErrorBoundary } from './components/error-boundary';
import { ApiClientError } from './lib/api';
import './index.css';

// Si cualquier petición (lectura o escritura) devuelve 401 —sesión caducada o cerrada en otra
// pestaña—, ya no hay sesión: App pide volver a entrar. En el login fallido ['me'] ya es null: no cambia nada.
function handleUnauthorized(error: Error) {
  if (error instanceof ApiClientError && error.status === 401) {
    queryClient.setQueryData(['me'], null);
  }
}

const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: handleUnauthorized }),
  mutationCache: new MutationCache({ onError: handleUnauthorized }),
  defaultOptions: {
    queries: {
      // No reintentar los 4xx, que no se van a arreglar solos, ni lo que ya ha agotado su tiempo.
      retry: (failureCount, error) =>
        failureCount < 2 &&
        !(error instanceof ApiClientError && error.status < 500) &&
        !(error instanceof DOMException),
    },
    mutations: {
      // Por defecto, TanStack Query deja en pausa las acciones lanzadas sin conexión y las envía al volver la
      // red: un borrado que se creía cancelado se haría minutos después. Así fallan en el momento.
      networkMode: 'always',
    },
  },
});

document.documentElement.lang = getLang();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </ErrorBoundary>
  </StrictMode>,
);
