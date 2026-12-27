import { tr } from '@launchpad/shared';
import { useId, useState, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { ErrorText } from '@/components/error-text';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

interface BodyProps {
  title: string;
  // Qué va a pasar, en una o dos frases.
  children: ReactNode;
  confirmLabel: string;
  destructive?: boolean;
  // Para lo que no tiene vuelta atrás: hay que escribir este nombre.
  nameToType?: string | undefined;
  // Una casilla (p. ej. «hacer una copia final») y su valor al abrir.
  option?: { label: string; initial: boolean } | undefined;
  // La mutación que hace el trabajo.
  action: { isPending: boolean; error: unknown; reset: () => void };
  onConfirm: (input: { typed: string; checked: boolean }) => void;
}

// Confirmación de las acciones que cortan algo o borran datos. Quien lo usa lo cierra cuando la acción
// termina bien; si falla, el error se ve dentro.
export function ConfirmDialog({
  open,
  onClose,
  ...body
}: BodyProps & { open: boolean; onClose: () => void }) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        // Con la acción en marcha no se cierra: cerrarlo no la cancelaría, solo la escondería.
        if (next || body.action.isPending) return;
        body.action.reset();
        onClose();
      }}
    >
      <AlertDialogContent>
        {/* Se monta de nuevo cada vez que se abre: el nombre escrito y la casilla empiezan de cero. */}
        <ConfirmBody {...body} />
      </AlertDialogContent>
    </AlertDialog>
  );
}

function ConfirmBody({
  title,
  children,
  confirmLabel,
  destructive = false,
  nameToType,
  option,
  action,
  onConfirm,
}: BodyProps) {
  const inputId = useId();
  const [typed, setTyped] = useState('');
  const [checked, setChecked] = useState(option?.initial ?? false);
  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle className="break-words">{title}</AlertDialogTitle>
        <AlertDialogDescription asChild>
          <div className="min-w-0 space-y-2 break-words">{children}</div>
        </AlertDialogDescription>
      </AlertDialogHeader>
      {nameToType !== undefined && (
        <div className="space-y-2">
          <Label htmlFor={inputId}>
            <span>
              {tr('Escribe ', 'Type ')}
              <code>{nameToType}</code>
              {tr(' para confirmarlo', ' to confirm')}
            </span>
          </Label>
          <Input
            id={inputId}
            value={typed}
            autoComplete="off"
            onChange={(e) => setTyped(e.target.value)}
          />
        </div>
      )}
      {option && (
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={checked}
            onChange={(e) => setChecked(e.target.checked)}
          />
          {option.label}
        </label>
      )}
      <ErrorText error={action.error} />
      <AlertDialogFooter>
        <AlertDialogCancel disabled={action.isPending}>
          {tr('Cancelar', 'Cancel')}
        </AlertDialogCancel>
        {/* Botón normal, no AlertDialogAction: el diálogo sigue abierto hasta que la acción termine. */}
        <Button
          variant={destructive ? 'destructive' : 'default'}
          disabled={action.isPending || (nameToType !== undefined && typed !== nameToType)}
          onClick={() => onConfirm({ typed, checked })}
        >
          {action.isPending && <Loader2 className="animate-spin" />}
          {confirmLabel}
        </Button>
      </AlertDialogFooter>
    </>
  );
}
