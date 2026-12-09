// "Build" mínimo sin dependencias: genera dist/index.html como haría Vite.
const fs = require('node:fs');
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync(
  'dist/index.html',
  '<!doctype html><title>spa</title><div id="root">spa fixture</div>',
);
console.log('build ok');
