import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './App';
import { ApiClientError } from './lib/api';
import './index.css';

// Si cualquier petición (lectura o escritura) devuelve 401 —sesión caducada o cerrada en otra
// pestaña— volvemos a la pantalla de login. En el login fallido ['me'] ya es null: no cambia nada.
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
      // No reintentar errores 4xx: no se van a arreglar solos.
      retry: (failureCount, error) =>
        !(error instanceof ApiClientError && error.status < 500) && failureCount < 2,
    },
  },
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
