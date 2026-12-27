import { tr } from '@launchpad/shared';
import { useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { Button } from '@/components/ui/button';

// El tema inicial lo aplica un script en index.html (antes de pintar). Aquí solo se alterna y se recuerda.
export function ThemeToggle() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));

  function toggle() {
    const next = !dark;
    document.documentElement.classList.toggle('dark', next);
    try {
      localStorage.setItem('theme', next ? 'dark' : 'light');
    } catch {
      // Navegación privada o almacenamiento bloqueado: el tema funciona igual, solo no se recuerda.
    }
    setDark(next);
  }

  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={toggle}
      aria-label={
        dark
          ? tr('Activar modo claro', 'Switch to light mode')
          : tr('Activar modo oscuro', 'Switch to dark mode')
      }
    >
      {dark ? <Sun /> : <Moon />}
    </Button>
  );
}
