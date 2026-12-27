import { tr } from '@launchpad/shared';
import { useState, type ReactNode } from 'react';
import { LogPane, StreamStatus } from '@/components/log-viewer';
import { formatTime } from '@/lib/format';
import { useLogStream } from '@/lib/use-log-stream';

// Piezas "en vivo" comunes a la app, la BD gestionada y los servicios del servidor: minigráfico, tarjeta con
// un dato y visor de logs en directo.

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
    return (
      <p className="text-muted-foreground text-xs">{tr('Recogiendo datos…', 'Collecting data…')}</p>
    );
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
      {/* El dibujo se estira a lo ancho de la tarjeta; vector-effect evita que se deforme el grosor. */}
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        className="h-12 w-full text-sky-600 dark:text-sky-400"
        role="img"
        aria-label={tr(
          `${label}: ${points.length} muestras de la última hora, actual ${format(points.at(-1)!.value)}`,
          `${label}: ${points.length} samples from the last hour, current ${format(points.at(-1)!.value)}`,
        )}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          const ratio = (event.clientX - rect.left) / rect.width;
          setHover(
            Math.max(0, Math.min(points.length - 1, Math.round(ratio * (points.length - 1)))),
          );
        }}
      >
        <path
          d={path}
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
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
              vectorEffect="non-scaling-stroke"
            />
            {/* El punto es un trazo de longitud cero: un <circle> se deformaría al estirar el dibujo. */}
            <path
              d={`M${x(hover)},${y(active.value)}h0`}
              stroke="currentColor"
              strokeWidth={8}
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </>
        )}
      </svg>
      {active && (
        <div className="bg-popover text-popover-foreground pointer-events-none absolute -top-7 right-0 rounded border px-2 py-0.5 text-xs shadow">
          {format(active.value)} · {formatTime(active.ts)}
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
  children?: ReactNode;
}) {
  return (
    <div className="space-y-1 rounded-md border p-3">
      <p className="text-muted-foreground text-xs">{title}</p>
      <p className="text-lg font-semibold tabular-nums">{value}</p>
      {children}
    </div>
  );
}

// Visor de logs en directo. Texto plano: React escapa el contenido. Se conservan las últimas 1000 líneas.
export function LiveLogViewer({ url, label, hint }: { url: string; label: string; hint: string }) {
  const stream = useLogStream(url, { live: true, maxLines: 1000 });
  const { lines } = stream;
  return (
    <div className="space-y-1">
      <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <StreamStatus stream={stream} ended={tr('Desactivados', 'Disabled')} />
        <span>· {hint}</span>
      </div>
      <LogPane
        label={label}
        lines={lines}
        className="bg-muted h-64 rounded-md p-3 whitespace-pre-wrap"
      >
        {lines.length === 0
          ? tr('Esperando líneas del contenedor…', 'Waiting for lines from the container…')
          : lines.join('\n')}
      </LogPane>
    </div>
  );
}
