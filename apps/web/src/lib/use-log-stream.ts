import { useCallback, useEffect, useRef, useState } from 'react';
import { streamProblem } from '@/lib/api';

// Conexión a un log por SSE (EventSource), común al log de un deploy y a los logs en directo.
//
// EventSource envía la cookie de sesión y reconecta solo tras un corte de red, pero si el servidor contesta
// otra cosa que un 200 (sesión caducada, demasiados visores, API reiniciándose) se rinde sin decir nada. Eso
// NO es el final del log: aquí es el estado `lost`, con su motivo, y se reintenta cada vez más despacio.

export type StreamState = 'connecting' | 'open' | 'reconnecting' | 'lost' | 'ended';

interface Log {
  lines: string[];
  // Cuántas líneas se han quitado por arriba al pasar del tope.
  dropped: number;
}

export interface LogStream extends Log {
  state: StreamState;
  // Por qué se ha perdido la conexión.
  problem: string | null;
  reconnect: () => void;
}

interface Options {
  // false = el log de un deploy: tiene final (`end`) y, tras un corte, el servidor sigue por donde iba.
  // true = logs en directo: no acaban nunca y cada conexión vuelve a mandar las últimas líneas.
  live: boolean;
  maxLines: number;
  // Solo para los que tienen final.
  onEnd?: () => void;
}

const EMPTY: Log = { lines: [], dropped: 0 };
const RETRY_MS = [2_000, 5_000, 10_000, 30_000];

export function useLogStream(url: string, { live, maxLines, onEnd }: Options): LogStream {
  const [log, setLog] = useState(EMPTY);
  const [state, setState] = useState<StreamState>('connecting');
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  // onEnd en una ref: si el padre pasa una función nueva en cada render, no se reabre el stream.
  const onEndRef = useRef(onEnd);
  useEffect(() => {
    onEndRef.current = onEnd;
  });

  useEffect(() => {
    let source: EventSource | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let retries = 0;
    let stopped = false;
    let pending: string[] = [];
    // true = lo próximo que llegue sustituye a lo que se ve (es el log otra vez desde el principio).
    let replace = false;

    function flush() {
      clearTimeout(flushTimer);
      flushTimer = undefined;
      const added = pending;
      const fromScratch = replace;
      pending = [];
      replace = false;
      setLog((current) => append(fromScratch ? EMPTY : current, added, maxLines));
    }

    function startOver() {
      pending = [];
      replace = true;
    }

    function connect() {
      const opened = new EventSource(url);
      source = opened;
      startOver();
      opened.onopen = () => {
        retries = 0;
        setState('open');
        if (live) startOver();
      };
      opened.addEventListener('line', (event) => {
        pending.push(event.data);
        // Un build suelta miles de líneas de golpe: se pintan por tandas, no una a una.
        flushTimer ??= setTimeout(flush, 100);
      });
      // El servidor pasa al log guardado en la BD: se descarta lo recibido para no duplicarlo.
      opened.addEventListener('reset', () => {
        startOver();
        flush();
      });
      opened.addEventListener('end', (event) => {
        // Imprescindible cerrar: si no, EventSource volvería a conectar al cerrarse el servidor.
        opened.close();
        if (pending.length > 0) flush();
        const { reason } = JSON.parse(event.data) as { reason?: string };
        if (live && reason !== 'disabled') {
          // Hay una versión nueva o el contenedor se ha parado: se espera al siguiente.
          setState('reconnecting');
          retryTimer = setTimeout(connect, RETRY_MS[0]);
        } else {
          setState('ended');
          onEndRef.current?.();
        }
      });
      opened.onerror = () => {
        if (opened.readyState === EventSource.CLOSED) void retryLater();
        else setState('reconnecting');
      };
    }

    async function retryLater() {
      const reason = await streamProblem(url);
      if (stopped) return;
      setProblem(reason);
      setState(reason === null ? 'reconnecting' : 'lost');
      retryTimer = setTimeout(connect, RETRY_MS[Math.min(retries++, RETRY_MS.length - 1)]);
    }

    connect();
    return () => {
      stopped = true;
      source?.close();
      clearTimeout(retryTimer);
      clearTimeout(flushTimer);
    };
  }, [url, live, maxLines, attempt]);

  const reconnect = useCallback(() => {
    setState('connecting');
    setAttempt((n) => n + 1);
  }, []);

  return { ...log, state, problem, reconnect };
}

function append(log: Log, added: string[], maxLines: number): Log {
  const lines = [...log.lines, ...added];
  const extra = Math.max(0, lines.length - maxLines);
  return { lines: extra > 0 ? lines.slice(extra) : lines, dropped: log.dropped + extra };
}
