import { useEffect, useRef, type ReactNode } from 'react';
import { useLocation, useNavigationType } from 'react-router';

// Título de una página: el de la pestaña del navegador (React lleva <title> al <head>) y el <h1>.
// Al navegar dentro del panel el navegador no carga otra página y un lector de pantalla no se entera del
// cambio: por eso el foco va al <h1>, que además deja el teclado al principio del contenido.
export function PageHeading({ title, children }: { title: string; children?: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const { key } = useLocation();
  const navigation = useNavigationType();
  useEffect(() => {
    // «default» es la primera página que se abre: ahí el navegador ya hace lo suyo.
    if (key === 'default') return;
    heading.current?.focus({ preventScroll: true });
    // Con «atrás», el navegador devuelve la página a donde estaba.
    if (navigation !== 'POP') window.scrollTo(0, 0);
  }, [key, navigation]);
  return (
    <>
      <title>{`${title} · Launchpad`}</title>
      <h1
        ref={heading}
        tabIndex={-1}
        className="flex min-w-0 items-center gap-2 text-2xl font-semibold break-words outline-none"
      >
        {children ?? title}
      </h1>
    </>
  );
}
