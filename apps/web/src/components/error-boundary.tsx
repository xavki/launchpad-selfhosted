import { tr } from '@launchpad/shared';
import { Component, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';

// Un error al pintar una página la dejaría en blanco: React desmonta todo lo que cuelga del componente que
// falla. Aquí se corta y se ofrece recargar. (React solo lo permite con un componente de clase.)
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="flex flex-col items-center gap-3 p-4 py-16 text-center">
        <p className="text-lg font-medium">
          {tr('Esta página ha fallado al mostrarse', 'This page failed to render')}
        </p>
        <p className="text-muted-foreground text-sm">
          {tr(
            'Es un error del panel: tus proyectos no se ven afectados.',
            'This is a dashboard error: your projects are not affected.',
          )}
        </p>
        <Button variant="outline" onClick={() => window.location.reload()}>
          {tr('Recargar', 'Reload')}
        </Button>
      </div>
    );
  }
}
