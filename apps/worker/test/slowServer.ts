import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    slowServerPort: number;
  }
}

/**
 * Runs in Node, outside workerd: an HTTP server whose answer sends its
 * headers and a first chunk at once, then a byte every 50 ms without end
 * (`/whole` answers a short body and ends),
 * so a test can cut a real `fetch` body read short (test/meteredFetch).
 */
export default async function setup(project: TestProject) {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    if (req.url === '/whole') {
      res.end('a whole body');
      return;
    }
    res.write('first chunk;');
    const timer = setInterval(() => res.write('.'), 50);
    req.on('close', () => clearInterval(timer));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  project.provide('slowServerPort', (server.address() as AddressInfo).port);
  return () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
}
