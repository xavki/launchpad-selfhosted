import { tr } from '@launchpad/shared';
import type { ReactNode } from 'react';
import { AlertCircle } from 'lucide-react';
import { Link } from 'react-router';
import { ErrorText } from '@/components/error-text';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';

// Una página que no se ha podido cargar: por qué, y qué se puede hacer.
export function LoadError({
  error,
  onRetry,
  children,
  backToProjects = false,
}: {
  error: unknown;
  onRetry: () => void;
  // Texto delante del mensaje.
  children?: ReactNode;
  backToProjects?: boolean;
}) {
  return (
    <Card className="border-destructive/50">
      <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
        <AlertCircle className="text-destructive size-8" />
        <ErrorText error={error} className="text-foreground text-base">
          {children}
        </ErrorText>
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="outline" onClick={onRetry}>
            {tr('Reintentar', 'Retry')}
          </Button>
          {backToProjects && (
            <Button variant="outline" asChild>
              <Link to="/">{tr('Volver a proyectos', 'Back to projects')}</Link>
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
