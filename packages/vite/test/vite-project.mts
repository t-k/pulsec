// Projects in a temporary directory, on real Vite servers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'vite';

// The real path, because Vite resolves the symlinks of a module id.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-delegation-')));
process.on('exit', () => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

export function project(name, files) {
  const dir = path.join(tmp, name);
  for (const [file, content] of Object.entries(files)) {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

export async function withServer(root, plugins, run, config = {}) {
  const server = await createServer({
    configFile: false,
    root,
    logLevel: 'silent',
    plugins,
    server: { middlewareMode: true, ws: false, watch: null, fs: { strict: false } },
    optimizeDeps: { noDiscovery: true },
    ...config,
  });
  try {
    return await run(server);
  } finally {
    await server.close();
  }
}

export const load = (root, plugins, entry, config) =>
  withServer(root, plugins, server => server.ssrLoadModule(entry), config);
export const clientCode = (root, plugins, url, config) =>
  withServer(root, plugins, async server => (await server.environments.client.transformRequest(url)).code, config);

export const CLASS_FIELDS = `
class Parent { constructor() { this.init(); } init(): void {} }
class Child extends Parent { v?: string; override init(): void { this.v = 'set'; } }
export const result = String(new Child().v);
`;
