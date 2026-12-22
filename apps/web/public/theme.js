// Aplica el tema antes de pintar, para evitar un destello claro en modo oscuro.
(function () {
  let theme = null;
  try {
    theme = localStorage.getItem('theme');
  } catch {
    // Sin almacenamiento (navegador muy restringido): el tema del sistema.
  }
  const dark = theme ? theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.classList.toggle('dark', dark);
})();
