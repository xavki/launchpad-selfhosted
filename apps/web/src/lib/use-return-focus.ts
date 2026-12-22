import { useRef } from 'react';

// Al cerrar un diálogo, Radix devuelve el foco a su `Trigger`. Aquí los diálogos se abren con un estado, sin
// `Trigger`, así que el foco se perdía y con teclado había que empezar otra vez desde el principio de la
// página. Este hook recuerda quién tenía el foco al abrir y se lo devuelve.
export function useReturnFocus() {
  const opener = useRef<Element | null>(null);
  return {
    // Se llama justo antes de mover el foco al diálogo: el foco sigue en quien lo abrió.
    rememberFocus: () => {
      opener.current = document.activeElement;
    },
    returnFocus: (event: Event) => {
      event.preventDefault();
      if (opener.current instanceof HTMLElement) opener.current.focus();
      // Si ya no está (se borró su fila) o está desactivado, al menos al contenido de la página.
      if (document.activeElement === document.body) document.querySelector('main')?.focus();
    },
  };
}
