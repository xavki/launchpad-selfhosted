import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { DeploymentStatus } from '@launchpad/shared';
import { api } from '@/lib/api';

type StreamState = 'connecting' | 'open' | 'reconnecting' | 'ended';

// Visor de logs en directo por SSE (EventSource).
// - EventSource envía la cookie de sesión (mismo origen) y reconecta solo, mandando Last-Event-ID
//   para retomar donde iba.
// - Se pinta como texto plano: React escapa el contenido, así que un log no puede inyectar HTML.
// - Autoscroll solo si el usuario está al final; si ha subido a leer algo, no se le mueve.
export function LogViewer({
  deploymentId,
  onEnd,
}: {
  deploymentId: string;
  onEnd?: (status: DeploymentStatus) => void;
}) {
  const [lines, setLines] = useState<string[]>([]);
  const [state, setState] = useState<StreamState>('connecting');
  const containerRef = useRef<HTMLPreElement>(null);
  const stickToBottom = useRef(true);
  // onEnd en una ref: si el padre pasa una función nueva en cada render, no se reabre el stream.
  const onEndRef = useRef(onEnd);
  useEffect(() => {
    onEndRef.current = onEnd;
  });

  // Un visor por deploy: el padre lo monta con key={deploymentId}, así que el estado empieza vacío.
  useEffect(() => {
    const source = new EventSource(api.deploymentLogsUrl(deploymentId));
    source.onopen = () => setState('open');
    source.addEventListener('line', (event) => {
      setLines((previous) => [...previous, event.data]);
    });
    // El servidor pasó al log guardado en la BD: descartamos lo recibido para no duplicar líneas.
    source.addEventListener('reset', () => setLines([]));
    source.addEventListener('end', (event) => {
      // Imprescindible cerrar: si no, EventSource reconectaría para siempre al cerrar el servidor.
      source.close();
      setState('ended');
      const { status } = JSON.parse(event.data) as { status: DeploymentStatus };
      onEndRef.current?.(status);
    });
    source.onerror = () => {
      // Error de red o respuesta no válida (401, 404...). Si el navegador no va a reintentar
      // (CLOSED), no hay nada más que hacer; si está reconectando, lo indicamos.
      setState(source.readyState === EventSource.CLOSED ? 'ended' : 'reconnecting');
    };
    return () => source.close();
  }, [deploymentId]);

  useEffect(() => {
    const element = containerRef.current;
    if (element && stickToBottom.current) element.scrollTop = element.scrollHeight;
  }, [lines]);

  function handleScroll() {
    const element = containerRef.current;
    if (!element) return;
    stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
  }

  return (
    <div className="overflow-hidden rounded-lg border">
      <div className="bg-muted/50 text-muted-foreground flex items-center justify-between border-b px-3 py-1.5 text-xs">
        <span>Log del build</span>
        <span className="flex items-center gap-1.5">
          {state !== 'ended' && <Loader2 className="size-3 animate-spin" />}
          {state === 'connecting' && 'Conectando…'}
          {state === 'open' && 'En directo'}
          {state === 'reconnecting' && 'Reconectando…'}
          {state === 'ended' && `${lines.length} líneas`}
        </span>
      </div>
      <pre
        ref={containerRef}
        onScroll={handleScroll}
        className="h-[28rem] overflow-auto bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-100"
        aria-live="polite"
      >
        {lines.length === 0 && state !== 'ended' && (
          <span className="text-zinc-500">Esperando al worker…</span>
        )}
        {lines.length === 0 && state === 'ended' && (
          <span className="text-zinc-500">Sin líneas de log.</span>
        )}
        {lines.map((line, index) => (
          <div key={index} className={line.startsWith('==> ') ? 'text-sky-300' : undefined}>
            {line || ' '}
          </div>
        ))}
      </pre>
    </div>
  );
}
