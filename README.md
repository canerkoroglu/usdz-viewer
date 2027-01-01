# usdz-viewer

A lightweight, self-hosted web viewer for **USD / USDA / USDC / USDZ** 3D assets with
**WebXR passthrough AR** (Meta Quest). One Express server, one Vite/three.js frontend,
no database, no user accounts — just one shared password at the door.

- Drop model files in `./data` — they are served **read-only**, never copied or modified.
- Desktop: orbit / zoom / pan, animation playback, full viewer-side lighting, shadows,
  environment and transform controls, model statistics.
- Quest: **Start AR** → passthrough → point a controller or a hand at a surface and **trigger / pinch** to place.
  Placement is true real-world scale (USD units are applied). A panel floating beside you shows what to do and has
  buttons for size, lighting and exit. See [AR controls](#ar-controls).
- Model gallery with preview thumbnails, sorting, format filters and search.
- Deep-link to any model — the URL reflects the current model (`/?model=chair.usdz`).

## Quick start

The compose file is set up for running behind a reverse proxy such as Nginx Proxy Manager: it
publishes **no host port** and joins an existing external Docker network named `proxy`, which the
proxy is attached to as well. Create that network once per host (skip this if it already exists):

```bash
docker network create proxy
```

Choose the viewer's password and put it in a `.env` file next to `docker-compose.yml`
(the file is git-ignored; Compose refuses to start without it), then start the viewer:

```bash
echo 'APP_PASSWORD=choose-a-long-password' > .env
docker compose up -d --build
```

Point a proxy host at **`usdz-viewer:8090`** ([see below](#running-behind-nginx-proxy-manager-https)),
open its URL and sign in with that password. Put `.usd` / `.usda` / `.usdc` / `.usdz` files in `./data`
and press **Refresh** in the Models dialog (or drag & drop a local file onto the viewer to preview
it without copying it anywhere).

### Without a reverse proxy

To reach the viewer directly (local testing, or the Quest over USB), publish the port in a
`docker-compose.override.yml` next to `docker-compose.yml`. Compose merges that file automatically,
and it is git-ignored, so it stays on the machine that needs it:

```yaml
services:
  usdz-viewer:
    ports:
      - "127.0.0.1:8090:8090"   # drop "127.0.0.1:" to reach it from the LAN
```

After `docker compose up -d`, the viewer is at **http://localhost:8090**. The `proxy` network still
has to exist.

```
./data        ← your models (bind-mounted read-only at /app/data)
docker compose logs -f usdz-viewer
docker compose down
```

The container runs as a non-root user with a read-only root filesystem, no Linux capabilities
and `no-new-privileges`, restarts unless stopped, and exposes a healthcheck on `GET /api/health`.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8090` | Listen port (validated, 1–65535) |
| `HOST` | `0.0.0.0` | Listen address |
| `DATA_DIR` | `/app/data` | Directory with the model files (read-only mount) |
| `TRUST_PROXY` | *(off)* | Trust `X-Forwarded-*` from these proxies: a hop count (`1`), or addresses/subnets/presets (`loopback, 172.16.0.0/12`). Needed behind a reverse proxy so rate limiting sees real client IPs. Avoid `true`. |
| `RATE_LIMIT_PER_MINUTE` | `600` | Requests per minute per client IP on `/api` and `/models` (`0` disables). The health probe is never limited. |
| `APP_PASSWORD` | *(none)* | Shared password for the whole viewer (see below). Unset = open to anyone who can reach it; `docker-compose.yml` requires it. |
| `SESSION_DAYS` | `30` | How long a sign-in lasts on a device (1–365). |

Invalid values stop the server at startup with a clear message.

### Password

With `APP_PASSWORD` set, every page, asset, API call and model download needs a sign-in; only
`/api/health` (the container healthcheck) stays open. Visitors get a small sign-in form and return
to the page they asked for — deep links like `/?model=chair.usdz` survive the detour. A device
stays signed in for `SESSION_DAYS` (an HTTP-only cookie; restarts keep it valid). To sign a
device out, open **/logout**; to sign *every* device out, change the password and restart.
After 10 wrong passwords from one IP, sign-in is locked for that IP for 15 minutes.

Behind a reverse proxy, set `TRUST_PROXY` so lock-outs apply per client (not to the proxy) and the
session cookie is marked `Secure`.

## HTTP API

| Route | Purpose |
|---|---|
| `GET /api/health` | `{"status":"ok","service":"usdz-viewer"}` — never needs a password |
| `GET /login`, `POST /login`, `GET /logout` | Sign-in form, sign-in, sign-out (only when `APP_PASSWORD` is set) |
| `GET /api/models` | Metadata for every supported file in `./data` (name, extension, size, url). Sorted, Unicode-safe, never cached. |
| `GET /models/<name>?v=<mtime>` | Streams one model (range requests supported, 1 h cache; the `v` query changes when the file changes). Strict path-traversal protection — only files directly inside `./data` with an allowed extension are served; symlinks are followed only while they stay inside `./data`. |

Errors are JSON (`{"error": "..."}`) on `/api` and `/models`; no paths or stack traces are ever
returned. Without a sign-in, `/api` and `/models` answer `401` and pages redirect to `/login`.
See [SECURITY.md](SECURITY.md) for the full security model.

## Deploying with `deploy.sh`

On a server with a git checkout, this takes the latest `main` from GitHub, builds the image there and
restarts the viewer:

```bash
./deploy.sh
```

It waits until the container reports healthy, and prints the last log lines if it does not. It needs
`.env` with `APP_PASSWORD` (and `TRUST_PROXY`, see below) and the `proxy` network. If the fetch or the
build fails, the running container is left as it is.

**Run it on servers only, not in a checkout you develop in:** it overwrites edits to tracked files and
drops unpushed commits (`git reset --hard origin/main`). Untracked and git-ignored files stay, so keep
host-specific settings in `.env` or `docker-compose.override.yml`.

## Deploying the prebuilt image (e.g. the Windows Docker host)

The image is built on demand, not on every push. Publish `ghcr.io/canerkoroglu/usdz-viewer:latest`
(plus a short-SHA tag) by running the **CI** workflow manually on `main` (Actions → CI → *Run
workflow*), or by pushing a version tag (`git tag v1.2.0 && git push --tags`, which also tags the
image `1.2.0`). On the host you can then skip building entirely:

```bash
docker compose pull
docker compose up -d
```

The host needs its own `.env` with `APP_PASSWORD` (and `TRUST_PROXY`, see below) next to
`docker-compose.yml`, and the `proxy` network. The compose file keeps its `build:` block, so `docker compose up -d --build` still builds locally.
GitHub creates the package as **private** on first publish: either make it public in the package's
settings on GitHub, or `docker login ghcr.io` on the host with a token that has `read:packages`.

## Running behind Nginx Proxy Manager (HTTPS)

WebXR only works in a **secure context**, so for the Quest you need HTTPS (or `localhost`, see below).

NPM and the viewer talk over the shared `proxy` Docker network, so the viewer needs no host port.

1. Attach the NPM container to the `proxy` network (in NPM's own compose file, or
   `docker network connect proxy <npm-container>`).
2. NPM → **Proxy Hosts → Add**: domain `3d.example.com`, scheme `http`, **forward host `usdz-viewer`**
   (the container name), **forward port `8090`**. Enable *Block Common Exploits* and *Websockets Support*.
3. **SSL** tab: request a Let's Encrypt certificate, enable *Force SSL* and *HTTP/2*.
4. Tell the viewer to trust the proxy, so rate limits and sign-in lock-outs apply per visitor (not to
   NPM's address, which would lock everyone out at once) and the session cookie is marked `Secure`.
   Find the network's subnet and add it to `.env`, then recreate the container:

   ```bash
   docker network inspect proxy --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}'
   ```

   ```bash
   echo 'TRUST_PROXY=10.200.23.0/24' >> .env   # use the subnet printed above
   docker compose up -d
   ```

5. Open `https://3d.example.com` on the Quest.

The frontend uses only relative URLs, so nothing else needs configuring.

### Testing on a Quest without a domain

Publish the port with a `docker-compose.override.yml` ([see above](#without-a-reverse-proxy)), connect
the headset over USB with developer mode on, then:

```bash
adb reverse tcp:8090 tcp:8090
```

Open **http://localhost:8090** in the Quest Browser — `localhost` counts as a secure context, so AR works.

## Controls

| Action | How |
|---|---|
| Orbit / zoom / pan | Drag / scroll / right-drag (two-finger on touch) |
| Fit camera to model | **F** key, double-click the viewer, or *Model transform → Fit camera* |
| Switch material variants | *Variants* section in the sidebar (appears when the file defines variant sets) — re-composes in place, no re-download; MaterialX-driven variants are baked to textures. Animation-type variant sets switch the playing clip instantly (no re-parse) and stay in sync with the transport clip picker. |
| Play / pause animation | **Space**, the transport bar at the bottom (scrub · clip · speed · loop: repeat / once / ping-pong), or the ▶/⏸ button in AR. Speed and loop mode persist across reloads. |
| Pick a model | **▤ Models** gallery — grid or list, sort by name / size / date / type, format filters, accent-insensitive search (`kucuk` finds *Küçük*), arrow keys move between cards |
| Preview thumbnails | Captured automatically the first time a model is viewed and cached in the browser (IndexedDB, refreshed when the file changes). **Generate previews** runs a one-off pass over models that have none — nothing is preloaded otherwise |
| Open a specific model | `/?model=<filename>` — the URL updates as you switch models |
| Preview a local file | Drag & drop a USD file onto the viewer (parsed in the browser, never uploaded) |
| Close dialogs | **Esc** |

All settings (lighting presets, lights, shadows, environment, ground, transform, quality, AR lighting)
persist in `localStorage`; **Reset all** restores the Quest-friendly defaults. The *Model info* section
shows dimensions (m / cm), mesh, triangle, material, texture and animation counts for the loaded file.

### AR controls

| Action | Controller | Hands |
|---|---|---|
| Place the model | Point at a surface, pull the trigger | Point at a surface, pinch |
| Move it | Hold the trigger on the model and point elsewhere | Pinch the model and hold |
| Scale and turn | Both triggers, or the thumbstick (↕ scale, ↔ turn) | Pinch with both hands |
| Reset / exit | A or X / B or Y, or the panel | Panel |
| Light and surroundings | Panel → *Light*: presets, brightness, light direction, shadow | same |

Changes made on the panel's *Light* page are the sidebar's settings: they are saved and stay after AR ends.
The first start may ask for permission to use hand tracking; the controllers work without it. On a phone, tap
to place the model and use the on-screen buttons.

## Development & tests

```bash
npm ci
DATA_DIR=./data npm start            # API + built app on http://localhost:8090 (no password)
APP_PASSWORD=dev DATA_DIR=./data npm start   # ...with the sign-in page
npm run dev                          # Vite dev server on http://localhost:5173 (proxies /api, /models to :8090)
VITE_HOST=0.0.0.0 npm run dev        # ...deliberately exposed on the LAN
npm test                             # server + frontend unit tests (Node's built-in runner)
npm run lint                         # ESLint
npm run format                       # Prettier (format:check in CI)
npm run check                        # lint + format check + tests
npm run build                        # production bundle -> dist/
npm run build:watch                  # rebuild dist/ on every change (pair with docker-compose.dev.yml)
```

Requires Node.js 24 or newer (the Docker image and CI use Node 26).

CI (`.github/workflows/ci.yml`) runs on Node 24 and 26 for pushes to `main` and pull requests
(docs-only changes are skipped): `npm audit`, lint, the format check, the test-suite and the build.
The Docker image (with SBOM and provenance, pushed and attested) is built only on a manual run or a
`v*` tag. Pull requests also get a dependency review, CodeQL scans pull requests and weekly, and
Dependabot keeps npm packages, GitHub Actions (SHA-pinned) and the base image current.

## Project layout

```
Dockerfile              multi-stage build (pinned node:26-alpine), non-root, no npm at runtime
docker-compose.yml      service on the external `proxy` network (no host port), read-only data + root fs, dropped capabilities, healthcheck
docker-compose.dev.yml  opt-in dev overlay: mounts dist/ + server.js, `node --watch`
deploy.sh               server-side update: reset to origin/main, image build, restart, health wait
server.js               Express 5 — API, traversal-safe streaming, CSP/headers, rate limits
SECURITY.md             threat model, controls and how to report issues
docs/ARCHITECTURE.md    how it all works: load pipeline, rendering, baking, performance notes
test/server.test.js     HTTP, path-safety, headers, symlink and rate-limit tests
test/utils.test.js      unit tests for the pure frontend helpers
test/usd.test.js        unit tests for USD parsing / variants / binding strength
test/mtlx.test.js       unit tests for the MaterialX graph evaluator
test/arinput.test.js    unit tests for the AR pointing maths and panel layout
index.html              Vite entry (must stay at the project root)
src/main.js             three.js scene, settings UI, animation, gallery, WebXR AR (app wiring)
src/config.js           defaults, presets, option tables, storage keys
src/usd.js              USD/USDA/USDC/USDZ parsing, variant enumeration, material-binding strength
src/mtlx.js             MaterialX baker: finds driven inputs, decodes images, makes textures
src/mtlxgraph.js        MaterialX graph compiler and evaluator (recolour variants, RealityKit approximations)
src/arinput.js          AR pointing and gesture maths: picking, dragging, two-handed scaling, clip planes
src/arpanel.js          the panel shown inside an AR session (canvas texture + hit areas)
src/utils.js            pure helpers (formatting, matching, deep merge)
src/storage.js          safe localStorage JSON helpers
src/thumbstore.js       IndexedDB persistence for gallery previews
src/dom.js              tiny DOM helpers
src/style.css           dark, responsive UI (sidebar on desktop, bottom sheet on phones)
vite.config.js          build (chunks, .br/.gz copies) + dev-server config (dev proxy to the backend)
```

## Known limitations

- **MaterialX materials**: the viewer bakes common node graphs (image, HSV, mix, math…) to textures — that is how recolour variants render. RealityKit-only nodes (camera background blur, environment radiance, unlit surfaces) are approximated and flagged under *Variants*.
- WebXR **light estimation** is used when the browser exposes it; otherwise the *AR lighting* mode is a manual fallback.
- Some USDC (binary crate) array types are skipped by three.js's parser with a console warning; such attributes are simply ignored.
- The viewer never writes to your model files. All lighting, shadow, ground, transform and animation state is viewer-side only.
