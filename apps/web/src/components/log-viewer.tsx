import { tr } from '@launchpad/shared';
import { memo, useEffect, useRef } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { formatNumber } from '@/lib/format';
import { useLogStream, type LogStream } from '@/lib/use-log-stream';

// Medido con un log de 25.000 líneas: pintarlo entero bloquea la página casi un segundo; con este tope, menos
// de 0,2 s. Lo que importa de un build largo está al final.
const MAX_LINES = 10_000;

// Log del build de un deploy, en directo mientras se construye y guardado después.
// - Se pinta como texto plano: React escapa el contenido, así que un log no puede inyectar HTML.
// - El padre lo monta con key={deploymentId}: un visor por deploy, que empieza vacío.
export function LogViewer({ deploymentId, onEnd }: { deploymentId: string; onEnd: () => void }) {
  const stream = useLogStream(api.deploymentLogsUrl(deploymentId), {
    live: false,
    maxLines: MAX_LINES,
    onEnd,
  });
  const { lines, dropped, state } = stream;
  return (
    <div className="overflow-hidden rounded-lg border">
      <div className="bg-muted/50 text-muted-foreground flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-xs">
        <span>{tr('Log del build', 'Build log')}</span>
        <StreamStatus
          stream={stream}
          ended={tr(
            `${formatNumber(dropped + lines.length)} líneas`,
            `${formatNumber(dropped + lines.length)} lines`,
          )}
        />
      </div>
      <LogPane
        label={tr('Log del build', 'Build log')}
        lines={lines}
        className="h-[28rem] bg-zinc-950 p-3 text-zinc-100"
      >
        {lines.length === 0 && (
          <span className="text-zinc-400">
            {state === 'ended' && tr('Sin líneas de log.', 'No log lines.')}
            {state === 'lost' && tr('No se ha podido leer el log.', 'Could not read the log.')}
            {state !== 'ended' &&
              state !== 'lost' &&
              tr('Esperando al worker…', 'Waiting for the worker…')}
          </span>
        )}
        {dropped > 0 && (
          <div className="text-zinc-400">
            {tr('Solo se muestran las últimas ', 'Only the last ')}
            {formatNumber(MAX_LINES)}
            {tr(' líneas.', ' lines are shown.')}
          </div>
        )}
        <LogLines lines={lines} dropped={dropped} />
      </LogPane>
    </div>
  );
}

// memo: los cambios de estado de la conexión no vuelven a recorrer miles de líneas.
const LogLines = memo(function LogLines({ lines, dropped }: { lines: string[]; dropped: number }) {
  return lines.map((line, index) => (
    // El número de línea dentro del log completo: no cambia al recortar por arriba.
    <div key={dropped + index} className={line.startsWith('==> ') ? 'text-sky-300' : undefined}>
      {line || ' '}
    </div>
  ));
});

// Caja con desplazamiento para un log. Baja sola con cada línea nueva, salvo que se haya subido a leer algo.
// Se puede recorrer con el teclado (tabIndex) y no es una región viva: un lector de pantalla intentaría leer
// cientos de líneas. De los cambios de estado avisa StreamStatus.
export function LogPane({
  label,
  lines,
  className,
  children,
}: {
  label: string;
  lines: string[];
  className: string;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    if (stick.current && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [lines]);
  return (
    <pre
      ref={ref}
      tabIndex={0}
      role="region"
      aria-label={label}
      onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        stick.current = scrollHeight - scrollTop - clientHeight < 40;
      }}
      className={`focus-visible:ring-ring overflow-auto font-mono text-xs leading-relaxed outline-none focus-visible:ring-[3px] focus-visible:ring-inset ${className}`}
    >
      {children}
    </pre>
  );
}

// Estado de la conexión de un log. Distingue «cortado» de «terminado» y, si está cortado, dice por qué.
export function StreamStatus({ stream, ended }: { stream: LogStream; ended: string }) {
  const { state, problem, reconnect } = stream;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-2">
      <span role="status" className="flex min-w-0 items-center gap-1.5">
        {state !== 'ended' && state !== 'lost' && <Loader2 className="size-3 animate-spin" />}
        {state === 'connecting' && tr('Conectando…', 'Connecting…')}
        {state === 'open' && tr('En directo', 'Live')}
        {state === 'reconnecting' && tr('Reconectando…', 'Reconnecting…')}
        {state === 'lost' && (
          <span className="text-red-700 dark:text-red-300">
            {tr('Conexión perdida: ', 'Connection lost: ')}
            {problem}
          </span>
        )}
        {state === 'ended' && ended}
      </span>
      {state === 'lost' && (
        <Button variant="outline" size="xs" className="text-foreground" onClick={reconnect}>
          {tr('Reconectar', 'Reconnect')}
        </Button>
      )}
    </span>
  );
}
