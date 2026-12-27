import { getLang, LANG_STORAGE_KEY } from '@launchpad/shared';
import { Button } from '@/components/ui/button';

// Alterna entre inglés y español. Se recarga la página: hay textos que se fijan al cargar.
export function LanguageToggle() {
  const next = getLang() === 'es' ? 'en' : 'es';

  function change() {
    try {
      localStorage.setItem(LANG_STORAGE_KEY, next);
    } catch {
      // Sin almacenamiento no se puede recordar la elección: se queda el idioma del navegador.
      return;
    }
    window.location.reload();
  }

  return (
    <Button
      variant="ghost"
      size="sm"
      className="px-2"
      onClick={change}
      lang={next}
      aria-label={next === 'es' ? 'ES, cambiar a español' : 'EN, switch to English'}
    >
      {next.toUpperCase()}
    </Button>
  );
}
