// This workbench runs with its own data directory, including its own model settings.
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/index.mjs';

const port = Number(process.env.IMPACT_DEMO_PORT || 4320);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid demo port.');
const dataDir = fileURLToPath(new URL('../.local-data/impact-demo/', import.meta.url));
const app = await createApp({ dataDir });
const server = app.listen(port, '127.0.0.1', () => {
  console.log('Paper Workbench · API Demo  http://127.0.0.1:' + port + '/impact-demo/');
});
server.on('error', error => {
  console.error(error.code === 'EADDRINUSE' ? 'Demo port is in use. Set IMPACT_DEMO_PORT to a free port.' : error.code);
  process.exitCode = 1;
});
