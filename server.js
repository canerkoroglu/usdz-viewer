/**
 * usdz-viewer — Express 5 backend
 *
 * Responsibilities:
 *   - Serve the built Vite frontend (dist/)
 *   - GET /api/health        -> liveness probe
 *   - GET /api/models        -> metadata for supported model files in the data dir
 *   - GET /models/:filename  -> stream a single model file (traversal-safe)
 *   - GET/POST /login, GET /logout -> optional shared-password gate (APP_PASSWORD)
 *
 * The original model files are NEVER copied into the image; they live on the
 * host and are bind-mounted read-only at DATA_DIR (default /app/data).
 *
 * Security model (see SECURITY.md): the server is read-only, has no user
 * accounts and no write endpoints; when APP_PASSWORD is set, every route but
 * the health probe needs a signed session cookie obtained with that one shared
 * password. Every request is confined to two directories (dist/ and the data
 * dir), responses carry a strict CSP and hardening headers, model files are
 * served as inert downloads, and API/model/login routes are rate limited.
 *
 * `createApp()` builds the Express app for a given configuration so the
 * test-suite can run instances against fixture folders; running this file
 * directly (`node server.js`) starts the real server.
 */

import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Supported model extensions (lowercase, without the dot).
export const ALLOWED_EXT = new Set(['usd', 'usda', 'usdc', 'usdz']);

// MIME types per extension. USDA is ASCII text; USDC is a binary crate; USD may
// be either, so we serve it as a safe binary stream; USDZ is a zip archive.
export const MIME_TYPES = {
  usd: 'model/vnd.usd',
  usda: 'text/plain; charset=utf-8',
  usdc: 'application/octet-stream',
  usdz: 'model/vnd.usdz+zip',
};

// Upper bound on catalogue entries, so a pathological data directory cannot
// turn one /api/models request into an unbounded amount of work.
export const MAX_MODELS = 5000;

// The viewer's Content-Security-Policy. Everything is same-origin; `data:` and
// `blob:` images cover generated thumbnails and textures unpacked from USDZ
// archives. No inline script or style, no plugins, no framing.
export const CSP_DIRECTIVES = {
  defaultSrc: ["'self'"],
  baseUri: ["'none'"],
  objectSrc: ["'none'"],
  frameAncestors: ["'none'"],
  formAction: ["'none'"],
  scriptSrc: ["'self'"],
  styleSrc: ["'self'"],
  imgSrc: ["'self'", 'data:', 'blob:'],
  connectSrc: ["'self'", 'blob:', 'data:'],
  fontSrc: ["'self'"],
  mediaSrc: ["'none'"],
  workerSrc: ["'none'"],
  manifestSrc: ["'self'"],
};

// Build output that exists in compressed copies, best encoding first.
const COMPRESSED_ASSET = /^\/assets\/[\w-][\w.-]*\.(?:js|css)$/;
const PRECOMPRESSED = [
  { encoding: 'br', suffix: '.br' },
  { encoding: 'gzip', suffix: '.gz' },
];

// ---- Shared-password gate (only when APP_PASSWORD is set) ------------------

export const SESSION_COOKIE = 'usdz_session';
// Failed sign-in attempts allowed per client IP per window before lock-out.
export const LOGIN_ATTEMPTS = 10;
const LOGIN_WINDOW_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

// The sign-in page is a plain form: no script at all, and its one inline
// <style> block is allowed by hash rather than with 'unsafe-inline'.
const LOGIN_STYLE = `
:root{color-scheme:dark}
*{box-sizing:border-box}
html,body{margin:0;height:100%}
body{display:grid;place-items:center;padding:24px;background:#0f1115;color:#e6e9ef;font:15px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
form{width:100%;max-width:340px;padding:28px;background:#171a21;border:1px solid #2a2f3a;border-radius:12px;display:grid;gap:12px}
h1{margin:0;font-size:20px}
p{margin:0;color:#9aa3b2}
.error{color:#ff5c5c;background:#3a1d1d;border-radius:7px;padding:8px 10px}
label{font-size:13px;color:#9aa3b2}
input{width:100%;padding:11px 12px;font:inherit;color:inherit;background:#0f1115;border:1px solid #3a4150;border-radius:7px}
input:focus{outline:2px solid #4c8dff;outline-offset:1px}
button{padding:11px;font:inherit;font-weight:600;color:#fff;background:#4c8dff;border:0;border-radius:7px;cursor:pointer}
button:hover{background:#6ba1ff}
`;
const LOGIN_CSP = [
  "default-src 'none'",
  `style-src 'sha256-${crypto.createHash('sha256').update(LOGIN_STYLE).digest('base64')}'`,
  'img-src data:',
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');
const FAVICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill='%234c8dff' d='M12 2 3 7v10l9 5 9-5V7z'/%3E%3C/svg%3E";

// Model files are data, never documents: if one is opened directly in a tab it
// must not be able to run script or load anything.
const MODEL_CSP = "default-src 'none'; sandbox";

// Powerful browser features the app does not use are disabled outright;
// WebXR (immersive AR) is allowed for this origin only.
const PERMISSIONS_POLICY = ['xr-spatial-tracking=(self)', 'camera=()', 'microphone=()', 'geolocation=()', 'payment=()', 'usb=()', 'serial=()', 'bluetooth=()', 'hid=()'].join(', ');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Parse Express's `trust proxy` setting from an environment string.
 * Unset / "false" -> false (default: do not trust X-Forwarded-* at all),
 * "true" -> true, an integer -> hop count, anything else -> a comma-separated
 * list of addresses / subnets / presets ("loopback", "uniquelocal", ...).
 */
export function parseTrustProxy(value) {
  if (value == null || value.trim() === '' || value.trim().toLowerCase() === 'false') return false;
  const v = value.trim();
  if (v.toLowerCase() === 'true') return true;
  if (/^\d+$/.test(v)) return Number(v);
  return v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseIntInRange(name, raw, fallback, min, max) {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid ${name}=${JSON.stringify(raw)} (expected an integer between ${min} and ${max})`);
  }
  return n;
}

/** Validated runtime configuration from environment variables. */
export function loadConfig(env = process.env) {
  return {
    host: env.HOST || '0.0.0.0',
    port: parseIntInRange('PORT', env.PORT, 8090, 1, 65535),
    dataDir: path.resolve(env.DATA_DIR || '/app/data'),
    distDir: path.resolve(__dirname, 'dist'),
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    // Requests per minute per client IP on /api and /models (0 disables).
    rateLimitPerMinute: parseIntInRange('RATE_LIMIT_PER_MINUTE', env.RATE_LIMIT_PER_MINUTE, 600, 0, 1_000_000),
    // Shared password for the whole viewer; empty/unset leaves it open.
    password: env.APP_PASSWORD || '',
    // How long a sign-in lasts on a device.
    sessionDays: parseIntInRange('SESSION_DAYS', env.SESSION_DAYS, 30, 1, 365),
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Return the lowercase extension (no dot) for a filename, or '' if none. */
export function extOf(filename) {
  const ext = path.extname(filename).toLowerCase();
  return ext.startsWith('.') ? ext.slice(1) : ext;
}

/** True for a plain, visible file name with a supported model extension. */
const isModelName = (name) => !name.startsWith('.') && ALLOWED_EXT.has(extOf(name));

/**
 * Resolve a user-supplied filename to an absolute path strictly inside
 * `dataDir`. Returns null if the name is unsafe or the extension is not allowed.
 *
 * Defends against: path traversal (../), absolute paths, encoded slashes,
 * sub-directory access, NUL bytes and disallowed extensions.
 */
export function resolveModelPath(rawName, dataDir) {
  if (typeof rawName !== 'string' || rawName.length === 0 || rawName.length > 255) return null;
  if (rawName.includes('\0')) return null;

  // A legitimate model filename is a single path component. If stripping the
  // directory part changes it, the caller tried to escape the data directory.
  const base = path.basename(rawName);
  if (base !== rawName || base.includes('\\')) return null;
  if (!isModelName(base)) return null; // also rejects '.', '..' and dotfiles

  const root = path.resolve(dataDir);
  const resolved = path.resolve(root, base);
  // The resolved file must live directly inside the data directory.
  if (path.dirname(resolved) !== root) return null;
  return resolved;
}

/** True if `child` is `parent` itself or lies anywhere beneath it. */
function isWithin(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Follow symlinks for a model inside the data directory and return the real
 * path plus stats — or null unless it is a regular file whose real location is
 * still inside the data directory. Symlinks between files in the library keep
 * working; a link pointing elsewhere (e.g. "x.usdz -> /etc/passwd" or into the
 * app's own code) is treated as if it did not exist.
 */
async function realModelFile(realRoot, candidate) {
  try {
    const real = await fsp.realpath(candidate);
    if (!isWithin(realRoot, real)) return null;
    const stat = await fsp.stat(real);
    return stat.isFile() ? { real, stat } : null;
  } catch {
    return null; // missing, dangling or unreadable
  }
}

/**
 * Stats of a directory entry that is a model, or null. Most entries are plain
 * files: they cannot lead out of the directory, so one lstat replaces resolving
 * the real path (file calls are slow on Docker bind mounts, and a listing makes
 * them for every file). lstat never follows a link that took the file's place.
 */
async function statEntry(realRoot, entry) {
  const candidate = path.join(realRoot, entry.name);
  if (!entry.isFile()) return (await realModelFile(realRoot, candidate))?.stat ?? null;
  const stat = await fsp.lstat(candidate).catch(() => null);
  return stat?.isFile() ? stat : null;
}

/** Real path of the data directory, or null if it does not exist. */
async function realDataRoot(root) {
  try {
    return await fsp.realpath(root);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// Natural, case-insensitive file name order. One shared collator:
// localeCompare() with options builds a new one for every comparison.
const nameOrder = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** Catalogue metadata for one model file. */
function describeModel(name, stat) {
  return {
    name,
    extension: extOf(name),
    size: stat.size,
    sizeMB: Math.round((stat.size / (1024 * 1024)) * 100) / 100,
    modified: stat.mtime.toISOString(),
    // The mtime query is a cache-buster: the file route is cached for an hour,
    // so replacing a model with the same name must yield a new URL.
    url: `/models/${encodeURIComponent(name)}?v=${Math.floor(stat.mtimeMs)}`,
  };
}

const sendJsonError = (res, status, error) => res.status(status).json({ error });

const scrypt = promisify(crypto.scrypt);
const SESSION_SALT = 'usdz-viewer/session/v1';
const SESSION_KEY_BYTES = 32;

/**
 * Stateless sessions for one shared password. A token is `<expiry>.<mac>`:
 * nothing is stored server-side, so restarts keep devices signed in, and the
 * MAC key is derived from the password, so changing APP_PASSWORD signs every
 * device out. Someone holding a leaked cookie can test password guesses
 * against it offline; scrypt makes each guess expensive, but only a long
 * password makes guessing hopeless.
 */
export function createSessionAuth(password, maxAgeMs) {
  if (typeof password !== 'string' || password === '') throw new Error('createSessionAuth() requires a password');
  const key = crypto.scryptSync(password, SESSION_SALT, SESSION_KEY_BYTES);
  const mac = (data) => crypto.createHmac('sha256', key).update(data).digest('base64url');
  return {
    /** Derives the candidate's key off the main thread, then compares in constant time. */
    async checkPassword(candidate) {
      return typeof candidate === 'string' && crypto.timingSafeEqual(await scrypt(candidate, SESSION_SALT, SESSION_KEY_BYTES), key);
    },
    issue(now = Date.now()) {
      const expires = (now + maxAgeMs).toString(36);
      return `${expires}.${mac(expires)}`;
    },
    verify(token, now = Date.now()) {
      const m = typeof token === 'string' && /^([0-9a-z]{1,12})\.([\w-]{43})$/.exec(token);
      if (!m) return false;
      if (!crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(mac(m[1])))) return false;
      return parseInt(m[1], 36) > now;
    },
  };
}

/** Value of one cookie from a Cookie header, or undefined. */
function readCookie(header, name) {
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

// A path on this origin: printable ASCII without backslashes, starting with a
// single "/" ("//host" and "/\host" would leave the site).
const SAFE_NEXT = /^\/(?![/\\])[\x21-\x5b\x5d-\x7e]*$/;

/** Where to go after signing in. Anything that is not a local path becomes "/". */
export function safeNextPath(value) {
  if (typeof value !== 'string' || value.length > 2048 || !SAFE_NEXT.test(value)) return '/';
  if (/^\/log(?:in|out)(?:[/?#]|$)/i.test(value)) return '/';
  return value;
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function loginPage({ next, error }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#0f1115">
<title>Sign in · USD Viewer</title>
<link rel="icon" href="${FAVICON}">
<style>${LOGIN_STYLE}</style>
</head>
<body>
<form method="post" action="/login">
<h1>USD Viewer</h1>
<p>Enter the password to continue.</p>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>\n` : ''}<input type="hidden" name="next" value="${escapeHtml(next)}">
<input type="text" name="username" value="usdz-viewer" autocomplete="username" hidden>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Sign in</button>
</form>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// App factory
// ---------------------------------------------------------------------------
export function createApp({ dataDir, distDir, trustProxy = false, rateLimitPerMinute = 600, password = '', sessionDays = 30 } = {}) {
  if (!dataDir || !distDir) throw new Error('createApp() requires dataDir and distDir');
  const root = path.resolve(dataDir);
  const auth = password ? createSessionAuth(password, sessionDays * DAY_MS) : null;
  // Behind a password, responses must not land in shared (proxy) caches.
  const cacheScope = auth ? 'private' : 'public';
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);

  // ---- Hardening headers on every response ---------------------------------
  app.use(
    helmet({
      contentSecurityPolicy: { useDefaults: false, directives: CSP_DIRECTIVES },
      // TLS is terminated by the reverse proxy (or absent on a LAN): HSTS
      // belongs there, where the HTTPS scheme is actually known.
      strictTransportSecurity: false,
      crossOriginResourcePolicy: { policy: 'same-origin' },
      referrerPolicy: { policy: 'no-referrer' },
      xFrameOptions: { action: 'deny' },
    })
  );
  app.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
    next();
  });

  // ---- Rate limiting (API + model downloads; static assets are exempt) -----
  if (rateLimitPerMinute > 0) {
    const limiter = rateLimit({
      windowMs: 60_000,
      limit: rateLimitPerMinute,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      skip: (req) => req.baseUrl === '/api' && req.path === '/health', // container healthchecks
      handler: (_req, res) => sendJsonError(res, 429, 'Too many requests, slow down'),
    });
    app.use(['/api', '/models'], limiter);
  }

  // ---- Shared-password gate -------------------------------------------------
  if (auth) {
    const isSignedIn = (req) => auth.verify(readCookie(req.headers.cookie, SESSION_COOKIE));
    // Secure follows the scheme the client used (set TRUST_PROXY behind a TLS proxy).
    const cookieOptions = (req) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/' });
    const redirect = (res, to) => {
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(303, to);
    };
    const sendLoginPage = (res, status, next, error) => {
      res.setHeader('Content-Security-Policy', LOGIN_CSP);
      res.setHeader('Cache-Control', 'no-store');
      res.status(status).type('html').send(loginPage({ next, error }));
    };

    // Brute-force protection: only failed attempts count, and once the limit
    // is reached even the right password is refused until the window ends.
    const loginLimiter = rateLimit({
      windowMs: LOGIN_WINDOW_MS,
      limit: LOGIN_ATTEMPTS,
      skipSuccessfulRequests: true,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      handler: (req, res) => sendLoginPage(res, 429, safeNextPath(req.body?.next), 'Too many attempts. Try again in a few minutes.'),
    });

    app.get('/login', (req, res) => {
      const next = safeNextPath(req.query.next);
      if (isSignedIn(req)) return redirect(res, next);
      sendLoginPage(res, 200, next);
    });

    app.post('/login', express.urlencoded({ extended: false, limit: '2kb', parameterLimit: 10 }), loginLimiter, async (req, res) => {
      const next = safeNextPath(req.body?.next);
      if (!(await auth.checkPassword(req.body?.password))) return sendLoginPage(res, 401, next, 'Wrong password.');
      res.cookie(SESSION_COOKIE, auth.issue(), { ...cookieOptions(req), maxAge: sessionDays * DAY_MS });
      redirect(res, next);
    });

    app.get('/logout', (req, res) => {
      res.clearCookie(SESSION_COOKIE, cookieOptions(req));
      redirect(res, '/login');
    });

    // Everything below needs a session — except the container healthcheck.
    app.use((req, res, next) => {
      if (req.path === '/api/health' || isSignedIn(req)) return next();
      res.setHeader('Cache-Control', 'no-store');
      if (/^\/(api|models)(\/|$)/i.test(req.path)) return sendJsonError(res, 401, 'Authentication required');
      if (req.method === 'GET' || req.method === 'HEAD') {
        return res.redirect(302, req.originalUrl === '/' ? '/login' : `/login?next=${encodeURIComponent(req.originalUrl)}`);
      }
      res.status(401).type('text/plain').send('Authentication required');
    });
  }

  // API responses must never be served stale (the model list changes whenever
  // files are added to the data directory).
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Health probe — used by the Docker healthcheck.
  app.get('/api/health', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'usdz-viewer' });
  });

  // Model catalogue — metadata only, no file contents are read.
  app.get('/api/models', async (_req, res) => {
    try {
      const realRoot = await realDataRoot(root);
      if (!realRoot) {
        // Empty-state: the data directory has not been mounted/created yet.
        // (The absolute host path is logged at startup, never sent to clients.)
        return res.status(200).json({ models: [], count: 0, warning: 'data directory not found' });
      }

      const entries = (await fsp.readdir(realRoot, { withFileTypes: true })).filter((entry) => isModelName(entry.name));
      const truncated = entries.length > MAX_MODELS;
      const listed = entries.slice(0, MAX_MODELS);
      const stats = await Promise.all(listed.map((entry) => statEntry(realRoot, entry)));
      const models = listed
        .map((entry, i) => stats[i] && describeModel(entry.name, stats[i]))
        .filter(Boolean)
        .sort((a, b) => nameOrder.compare(a.name, b.name));

      const body = { models, count: models.length };
      if (truncated) body.warning = `only the first ${MAX_MODELS} files are listed`;
      res.status(200).json(body);
    } catch (err) {
      console.error('[api/models] failed to list models:', err);
      sendJsonError(res, 500, 'Failed to list models');
    }
  });

  // Unknown API routes get a JSON 404 rather than falling through to static.
  app.use('/api', (_req, res) => sendJsonError(res, 404, 'Not found'));

  // Stream a single model file. res.sendFile is range-aware and streamed — the
  // file is never buffered fully into memory.
  app.get('/models/:filename', async (req, res) => {
    const candidate = resolveModelPath(req.params.filename, root);
    if (!candidate) return sendJsonError(res, 400, 'Invalid or unsupported model filename');

    const realRoot = await realDataRoot(root).catch(() => null);
    const file = realRoot && (await realModelFile(realRoot, candidate));
    if (!file) return sendJsonError(res, 404, 'Model not found');

    res.setHeader('Content-Type', MIME_TYPES[extOf(candidate)] || 'application/octet-stream');
    res.setHeader('Cache-Control', `${cacheScope}, max-age=3600`);
    res.setHeader('Content-Security-Policy', MODEL_CSP);

    // Relative to the real data root so `send` only inspects the part we
    // control for dot-segments (the data dir itself may live under a dot dir).
    const relative = path.relative(realRoot, file.real);
    res.sendFile(relative, { root: realRoot, dotfiles: 'deny' }, (sendErr) => {
      if (sendErr && !res.headersSent) {
        // send() reports client-side problems (403/404/416…) via err.status;
        // only genuine server failures deserve an error log and a 500.
        const status = sendErr.status || sendErr.statusCode || 500;
        if (status >= 500) console.error('[models] send failed:', sendErr);
        // Drop the model's headers so the JSON error isn't labelled as the file.
        for (const h of ['Cache-Control', 'Content-Type', 'ETag', 'Last-Modified']) res.removeHeader(h);
        sendJsonError(res, status, status === 404 ? 'Model not found' : 'Failed to send model');
      } else if (sendErr && sendErr.code !== 'ECONNABORTED') {
        // Connection dropped mid-stream; nothing more we can do.
        console.warn('[models] stream aborted:', sendErr.message);
      }
    });
  });

  // Anything else under /models (nested paths, bare /models) gets a JSON 404 too.
  app.use('/models', (_req, res) => sendJsonError(res, 404, 'Not found'));

  // Hashed bundles have ready-made .br / .gz copies next to them (see
  // vite.config.js): answer with the best one the client accepts. The name
  // pattern admits single files in assets/ only.
  app.use(async (req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !COMPRESSED_ASSET.test(req.path)) return next();
    res.vary('Accept-Encoding');
    for (const { encoding, suffix } of PRECOMPRESSED) {
      if (!req.acceptsEncodings(encoding)) continue;
      const file = path.join(distDir, `${req.path}${suffix}`);
      const found = await fsp.access(file).then(
        () => true,
        () => false // built without copies (e.g. `npm run build:watch`)
      );
      if (!found) continue;
      res.setHeader('Content-Encoding', encoding);
      res.type(path.extname(req.path));
      req.url = req.url.replace(req.path, `${req.path}${suffix}`);
      break;
    }
    next();
  });

  // Static frontend (built by Vite). Served after the API routes so it never
  // shadows them. index.html is returned for "/".
  app.use(
    express.static(distDir, {
      index: 'index.html',
      dotfiles: 'ignore',
      setHeaders(res, filePath) {
        // Hashed asset files can be cached aggressively; keep HTML revalidated.
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache');
        } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', `${cacheScope}, max-age=31536000, immutable`);
        }
      },
    })
  );

  // Plain 404 for everything else (no reflected request path).
  app.use((_req, res) => res.status(404).type('text/plain').send('Not found'));

  // Last-resort error handler: never leak stack traces or internal messages.
  // (Express identifies error handlers by their four-argument signature.)
  app.use((err, req, res, _next) => {
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    if (status >= 500) console.error('[server] unhandled error:', err);
    if (res.headersSent) return res.end();
    const message = status >= 500 ? 'Internal server error' : 'Bad request';
    if (/^\/(api|models)(\/|$)/.test(req.path)) return sendJsonError(res, status, message);
    res.status(status).type('text/plain').send(message);
  });

  return app;
}

// ---------------------------------------------------------------------------
// Startup (only when executed directly, not when imported by tests)
// ---------------------------------------------------------------------------
export function start(config = loadConfig()) {
  const app = createApp(config);
  const server = app.listen(config.port, config.host, () => {
    console.log(`[usdz-viewer] listening on http://${config.host}:${config.port}`);
    console.log(`[usdz-viewer] data directory: ${config.dataDir}`);
    if (config.trustProxy !== false) console.log(`[usdz-viewer] trusting proxy: ${JSON.stringify(config.trustProxy)}`);
    if (config.password) {
      console.log(`[usdz-viewer] password protection: on (sign-ins last ${config.sessionDays} days)`);
      if (config.password.length < 8) console.warn('[usdz-viewer] WARNING: APP_PASSWORD is shorter than 8 characters.');
    } else {
      console.warn('[usdz-viewer] WARNING: APP_PASSWORD is not set — anyone who can reach this server can use it.');
    }
    if (!fs.existsSync(config.distDir)) {
      console.warn(`[usdz-viewer] WARNING: dist directory missing at ${config.distDir} — did you run "npm run build"?`);
    }
    if (!fs.existsSync(config.dataDir)) {
      console.warn(`[usdz-viewer] WARNING: data directory missing at ${config.dataDir} — /api/models will be empty.`);
    }
  });

  // Slow-client protection: requests here are GETs (plus a tiny sign-in form),
  // so they must arrive promptly. (Responses — large model downloads — are not limited.)
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  // Graceful shutdown so "docker compose down" / restarts are clean.
  const shutdown = (signal) => {
    console.log(`[usdz-viewer] received ${signal}, shutting down`);
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    // Force-exit if connections linger.
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return server;
}

// Compare real paths: Node resolves the main module through symlinks, argv[1] does not.
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1]);
if (isMain) {
  try {
    start();
  } catch (err) {
    console.error(`[usdz-viewer] ${err.message}`);
    process.exit(1);
  }
}
