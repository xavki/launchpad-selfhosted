import { useEffect, useRef } from 'react';

// Al fallar la validación, lleva el foco al primer campo con error: en un formulario largo puede estar fuera
// de la vista y parecería que el botón no hace nada. `errors` tiene que ser un objeto nuevo en cada intento.
export function useFocusFirstError(errors: object) {
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (Object.keys(errors).length === 0) return;
    form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [errors]);
  return form;
}
