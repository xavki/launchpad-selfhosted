// Servidor mínimo sin dependencias que escucha en PORT.
const http = require('node:http');
const port = Number(process.env.PORT ?? 3000);
http
  .createServer((_req, res) => res.end('node start fixture\n'))
  .listen(port, () => console.log(`escuchando en ${port}`));
