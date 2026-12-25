import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { defineConfig } from 'vite';

// The Express backend (`npm start`) serves /api, /models and the optional
// sign-in pages; in development the Vite server proxies those to it.
const backend = process.env.BACKEND_URL || 'http://localhost:8090';
const proxy = { '/api': backend, '/models': backend, '/login': backend, '/logout': backend };

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

/**
 * Write .br and .gz copies of the hashed bundles, which server.js sends to
 * clients that accept them. Compressing once at build time allows the slowest,
 * best setting and costs the server nothing. Skipped in watch mode: rebuilds
 * should stay fast, and the server falls back to the plain files.
 */
function precompress() {
  return {
    name: 'precompress',
    apply: 'build',
    async writeBundle({ dir }, bundle) {
      if (this.meta.watchMode) return;
      const files = Object.keys(bundle).filter((name) => /^assets\/.*\.(js|css)$/.test(name));
      await Promise.all(
        files.map(async (name) => {
          const file = path.join(dir, name);
          const source = await fsp.readFile(file);
          await fsp.writeFile(`${file}.br`, await brotli(source, { params: { [zlib.constants.BROTLI_PARAM_SIZE_HINT]: source.length } }));
          await fsp.writeFile(`${file}.gz`, await gzip(source, { level: 9 }));
        })
      );
    },
  };
}

// Minimal, explicit Vite config.
// - Project root is the repo root; index.html lives here (Vite's default entry).
// - Root-relative base ('/') because the app is deployed at a domain root
//   (optionally behind Nginx Proxy Manager mapping a subdomain -> :8090).
// - three.js produces one large chunk; raise the warning limit to avoid noise.
//   It gets a file of its own, so an app update does not make browsers fetch it
//   again. Its area-light tables stay out of it: main.js loads them on demand.
export default defineConfig({
  base: '/',
  plugins: [precompress()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    chunkSizeWarningLimit: 2000,
    sourcemap: false,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: 'three', test: /node_modules[\\/]three[\\/](?!examples[\\/]jsm[\\/]lights[\\/])/ }],
        },
      },
    },
  },
  // The dev server listens on localhost only; set VITE_HOST=0.0.0.0 to expose
  // it on the LAN deliberately (it serves unbundled sources).
  server: {
    host: process.env.VITE_HOST || 'localhost',
    port: 5173,
    strictPort: true,
    proxy,
  },
  preview: {
    host: process.env.VITE_HOST || 'localhost',
    proxy,
  },
});
