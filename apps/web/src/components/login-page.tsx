import { tr } from '@launchpad/shared';
import { useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2, Rocket } from 'lucide-react';
import type { SessionInfo } from '@launchpad/shared';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ErrorText } from '@/components/error-text';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { LanguageToggle } from '@/components/language-toggle';
import { ThemeToggle } from '@/components/theme-toggle';
import { api } from '@/lib/api';

export function LoginPage() {
  const queryClient = useQueryClient();
  return (
    <main className="relative flex min-h-screen items-center justify-center p-4">
      <title>{tr('Entrar · Launchpad', 'Sign in · Launchpad')}</title>
      <div className="absolute top-4 right-4 flex items-center gap-1">
        <LanguageToggle />
        <ThemeToggle />
      </div>
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>
            <h1 className="flex items-center gap-2 text-xl">
              <Rocket className="size-5" /> Launchpad
            </h1>
          </CardTitle>
          <CardDescription>
            {tr('Accede al panel de administración', 'Access the admin dashboard')}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <LoginForm autoFocus onLogin={(session) => queryClient.setQueryData(['me'], session)} />
        </CardContent>
      </Card>
    </main>
  );
}

// La sesión ha caducado con el panel abierto. Se vuelve a entrar en un diálogo, sin desmontar lo que hay
// detrás. No se puede cerrar de otra forma, y el fondo es opaco: sin sesión no se enseñan los datos.
export function SessionExpiredDialog({ open, username }: { open: boolean; username: string }) {
  const queryClient = useQueryClient();
  return (
    <Dialog open={open}>
      <DialogContent
        showCloseButton={false}
        overlayClassName="bg-background"
        className="sm:max-w-sm"
      >
        <DialogHeader>
          <DialogTitle>{tr('Tu sesión ha caducado', 'Your session has expired')}</DialogTitle>
          <DialogDescription>
            {tr(
              'Vuelve a entrar para seguir donde estabas: lo que tenías a medias no se ha perdido.',
              'Sign in again to carry on where you were: your unfinished work has not been lost.',
            )}
          </DialogDescription>
        </DialogHeader>
        <LoginForm
          initialUsername={username}
          onLogin={(session) => {
            queryClient.setQueryData(['me'], session);
            // Lo que se haya intentado cargar mientras tanto ha fallado con un 401.
            void queryClient.invalidateQueries();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function LoginForm({
  onLogin,
  initialUsername = '',
  autoFocus = false,
}: {
  onLogin: (session: SessionInfo) => void;
  initialUsername?: string;
  // En el diálogo no hace falta: ya lleva él el foco al primer campo.
  autoFocus?: boolean;
}) {
  const [username, setUsername] = useState(initialUsername);
  const [password, setPassword] = useState('');
  const login = useMutation({ mutationFn: api.login, onSuccess: onLogin });

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    login.mutate({ username, password });
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="username">{tr('Usuario', 'Username')}</Label>
        <Input
          id="username"
          autoComplete="username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          required
          autoFocus={autoFocus}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="password">{tr('Contraseña', 'Password')}</Label>
        <Input
          id="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
      </div>
      <ErrorText error={login.error} />
      <Button type="submit" className="w-full" disabled={login.isPending}>
        {login.isPending && <Loader2 className="animate-spin" />}
        {tr('Entrar', 'Sign in')}
      </Button>
    </form>
  );
}
