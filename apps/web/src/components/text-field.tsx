import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

// Campo de texto con su ayuda y su error. Los dos están asociados al campo (aria-describedby) para que un
// lector de pantalla los lea al llegar a él, y la ayuda no desaparece cuando hay un error: suele decir cómo
// arreglarlo.
export function TextField({
  id,
  label,
  placeholder,
  hint,
  error,
  value,
  onChange,
  type = 'text',
}: {
  id: string;
  label: string;
  placeholder: string;
  hint?: string | undefined;
  error: string | undefined;
  value: string;
  onChange: (value: string) => void;
  type?: 'text' | 'number';
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type={type}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        {...describedBy(id, hint, error)}
      />
      <FieldHelp id={id} hint={hint} error={error} />
    </div>
  );
}

// Atributos del campo y textos que lleva debajo, también para los que no son un <input> (p. ej. <textarea>).
export function describedBy(id: string, hint: string | undefined, error: string | undefined) {
  const ids = [error && `${id}-error`, hint && `${id}-help`].filter(Boolean).join(' ');
  return {
    'aria-invalid': error ? true : undefined,
    'aria-describedby': ids || undefined,
  };
}

export function FieldHelp({
  id,
  hint,
  error,
}: {
  id: string;
  hint?: string | undefined;
  error: string | undefined;
}) {
  return (
    <>
      {error && (
        <p id={`${id}-error`} className="text-destructive text-xs">
          {error}
        </p>
      )}
      {hint && (
        <p id={`${id}-help`} className="text-muted-foreground text-xs">
          {hint}
        </p>
      )}
    </>
  );
}
