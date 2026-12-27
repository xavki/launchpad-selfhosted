import { tr } from '@launchpad/shared';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { notifyManager, useQueryClient } from '@tanstack/react-query';
import { WifiOff } from 'lucide-react';
import { Button } from '@/components/ui/button';

const STALE = tr(
  'No se pudieron actualizar los datos: se muestran los últimos recibidos.',
  'Could not refresh the data: showing the last received.',
);
const OFFLINE = tr(
  'Sin conexión: lo que falta se cargará al recuperarla.',
  'Offline: the rest will load when the connection is back.',
);

// Aviso común a todas las páginas: algún dato en pantalla no se ha podido refrescar (la API se está
// reiniciando, no hay conexión…) o, sin conexión, ni siquiera cargar. Lo que se veía sigue ahí —también los
// formularios a medias— y se reintenta solo cada 10 s.
export function StaleNotice() {
  const queryClient = useQueryClient();
  const cache = queryClient.getQueryCache();
  const notice = useSyncExternalStore(
    useCallback((notify) => cache.subscribe(notifyManager.batchCalls(notify)), [cache]),
    () => {
      const shown = cache.getAll().filter((query) => query.isActive());
      // Sin conexión, una consulta no falla: se queda en pausa.
      const paused = shown.filter((query) => query.state.fetchStatus === 'paused');
      if (paused.some((query) => query.state.data === undefined)) return OFFLINE;
      const failed = shown.filter((query) => query.state.status === 'error');
      return [...paused, ...failed].some((query) => query.state.data !== undefined) ? STALE : null;
    },
  );
  const retry = useCallback(
    () => void queryClient.refetchQueries({ type: 'active' }),
    [queryClient],
  );
  useEffect(() => {
    if (!notice) return;
    const timer = setInterval(retry, 10_000);
    return () => clearInterval(timer);
  }, [notice, retry]);

  return (
    <div role="status">
      {notice && (
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-sm text-amber-800 dark:text-amber-300">
          <WifiOff className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">{notice}</span>
          <Button variant="outline" size="sm" className="text-foreground" onClick={retry}>
            {tr('Reintentar', 'Retry')}
          </Button>
        </div>
      )}
    </div>
  );
}
