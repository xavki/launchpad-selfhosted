import { useEffect, useRef, useState } from 'react';

// Piezas reutilizables de "en vivo" (Fase 6: métricas y logs de la app; cierre de la Fase 7: BD
// gestionada). Un único visor de logs y un único minigráfico, parametrizados por la URL del SSE y el
// texto de qué se oculta: el mecanismo (EventSource, reconexión al recibir `end`, 1000 líneas) es el
// mismo para la app y para la BD.

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

// Minigráfico de una sola serie (un tono, sin leyenda: lo nombra el título de la tarjeta). Al pasar el
// ratón muestra el valor y la hora del punto más cercano. Debajo, el valor actual como texto.
export function Sparkline({
  points,
  format,
  label,
  max,
}: {
  points: { ts: number; value: number }[];
  format: (value: number) => string;
  label: string;
  max?: number;
}) {
  const [hover, setHover] = useState<number | null>(null);
  if (points.length < 2) {
    return <p className="text-muted-foreground text-xs">Recogiendo datos…</p>;
  }
  const width = 240;
  const height = 48;
  const top = Math.max(max ?? 0, ...points.map((p) => p.value), 1e-9);
  const x = (i: number) => (i / (points.length - 1)) * width;
  const y = (v: number) => height - 2 - (v / top) * (height - 4);
  const path = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`)
    .join(' ');
  const active = hover === null ? null : points[hover];
  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-12 w-full text-sky-600 dark:text-sky-400"
        role="img"
        aria-label={`${label}: ${points.length} muestras de la última hora, actual ${format(points.at(-1)!.value)}`}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          const ratio = (event.clientX - rect.left) / rect.width;
          setHover(
            Math.max(0, Math.min(points.length - 1, Math.round(ratio * (points.length - 1)))),
          );
        }}
      >
        <path d={path} fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round" />
        {active && hover !== null && (
          <>
            <line
              x1={x(hover)}
              x2={x(hover)}
              y1={0}
              y2={height}
              className="stroke-muted-foreground"
              strokeWidth={1}
              strokeDasharray="2 2"
            />
            <circle
              cx={x(hover)}
              cy={y(active.value)}
              r={4}
              fill="currentColor"
              className="stroke-background"
              strokeWidth={2}
            />
          </>
        )}
      </svg>
      {active && (
        <div className="bg-popover text-popover-foreground pointer-events-none absolute -top-7 right-0 rounded border px-2 py-0.5 text-xs shadow">
          {format(active.value)} · {new Date(active.ts).toLocaleTimeString()}
        </div>
      )}
    </div>
  );
}

export function Tile({
  title,
  value,
  children,
}: {
  title: string;
  value: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="space-y-1 rounded-md border p-3">
      <p className="text-muted-foreground text-xs">{title}</p>
      <p className="text-lg font-semibold tabular-nums">{value}</p>
      {children}
    </div>
  );
}

// Visor de logs en directo por SSE. Si el servidor envía `end` (versión nueva, o la BD deja de estar
// lista), se reconecta solo. Texto plano: React escapa el contenido. Se conservan las últimas 1000 líneas.
export function LiveLogViewer({ url, hint }: { url: string; hint: string }) {
  const [lines, setLines] = useState<string[]>([]);
  const [state, setState] = useState<'connecting' | 'open' | 'reconnecting'>('connecting');
  const ref = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    let source: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const open = () => {
      source = new EventSource(url);
      source.onopen = () => setState('open');
      source.addEventListener('line', (event) =>
        setLines((previous) => [...previous, event.data].slice(-1000)),
      );
      source.addEventListener('end', () => {
        source?.close();
        setState('reconnecting');
        retry = setTimeout(open, 2000);
      });
      source.onerror = () => setState('reconnecting');
    };
    open();
    return () => {
      clearTimeout(retry);
      source?.close();
    };
  }, [url]);

  useEffect(() => {
    if (stick.current && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [lines]);

  return (
    <div className="space-y-1">
      <p className="text-muted-foreground text-xs">
        {state === 'open' ? 'En directo' : 'Conectando…'} · {hint}
      </p>
      <pre
        ref={ref}
        onScroll={(event) => {
          const el = event.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className="bg-muted h-64 overflow-auto rounded-md p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap"
      >
        {lines.length === 0 ? 'Esperando líneas del contenedor…' : lines.join('\n')}
      </pre>
    </div>
  );
}
