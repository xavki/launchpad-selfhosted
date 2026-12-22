import { useEffect, useState } from 'react';

// La hora actual, puesta al día cada `intervalMs` («Actualizado hace X s»).
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
