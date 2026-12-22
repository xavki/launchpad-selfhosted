import type { ReactNode } from 'react';
import { errorMessage } from '@/lib/api';
import { cn } from '@/lib/utils';

// El error de una acción o de una carga, junto a lo que ha fallado (no pinta nada si no hay error).
// role="alert": un lector de pantalla lo lee en cuanto aparece.
export function ErrorText({
  error,
  children,
  className,
}: {
  error: unknown;
  // Texto delante del mensaje: «No se pudo cargar el historial: ».
  children?: ReactNode;
  className?: string;
}) {
  if (!error) return null;
  return (
    <p role="alert" className={cn('text-destructive text-sm break-words', className)}>
      {children}
      {errorMessage(error)}
    </p>
  );
}

// Una consulta que ha fallado sin tener ningún dato que enseñar. Si ya había datos se siguen viendo, y del
// fallo al refrescarlos avisa la cabecera (stale-notice.tsx).
export function QueryError({
  query,
  children,
  className,
}: {
  query: { isLoadingError: boolean; error: unknown };
  children?: ReactNode;
  className?: string;
}) {
  return (
    <ErrorText error={query.isLoadingError ? query.error : null} className={className}>
      {children}
    </ErrorText>
  );
}
