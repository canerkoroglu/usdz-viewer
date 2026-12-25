# Architecture

How usdz-viewer is put together, what happens between picking a model and seeing it, and
which performance decisions the code relies on. For installation and configuration see the
[README](../README.md), for the threat model see [SECURITY.md](../SECURITY.md).

- [Overview](#overview)
- [Server](#server)
- [Frontend modules](#frontend-modules)
- [Start-up](#start-up)
- [Loading a model](#loading-a-model)
- [Variants](#variants)
- [MaterialX baking](#materialx-baking)
- [Rendering](#rendering)
- [AR session](#ar-session)
- [Stored state](#stored-state)
- [AI usage](#ai-usage)
- [Performance notes](#performance-notes)

## Overview

```mermaid
flowchart LR
  subgraph Host
    data[("./data<br/>model files")]
  end
  subgraph Server["Node container: server.js"]
    gate["Password gate<br/>(optional)"]
    api["/api/models<br/>file metadata"]
    files["/models/:name<br/>range-aware stream"]
    static["dist/<br/>built frontend"]
  end
  subgraph Browser
    app["Vite bundle<br/>src/main.js"]
    three["three.js / WebGL"]
    store[("localStorage<br/>IndexedDB")]
  end
  data -- "read-only mount" --> api & files
  gate --> api & files & static
  static --> app
  api --> app
  files --> app
  app --> three
  app <--> store
```

The server only lists and streams files. Everything specific to USD (unpacking, parsing,
composing, baking materials, rendering) runs in the browser. There is no database, no
background job and no write endpoint, and neither side contacts another service.

## Server

`server.js` is a single Express 5 app. `createApp(config)` builds it, so tests can run
instances against fixture folders; `start()` adds the listener, timeouts and shutdown.

Requests pass through these steps in order:

| Step | Applies to | Purpose |
|---|---|---|
| Security headers | everything | Helmet with a strict same-origin CSP, plus `Permissions-Policy` |
| Rate limit | `/api`, `/models` | Per client IP; the health probe is exempt |
| Password gate | everything but `/api/health` | Only with `APP_PASSWORD`; stateless signed cookie |
| `/api/models` | | Directory listing, never cached |
| `/models/:name` | | Path check, symlink check, then a streamed response with range support |
| Precompressed assets | `/assets/*.js`, `*.css` | Serves the `.br` or `.gz` copy the client accepts |
| Static files | the rest | `index.html` is revalidated, hashed assets are immutable |

The listing uses one `lstat` for a plain file. Only entries that are not plain files, such as
symlinks, take the slower path that resolves the real location and checks that it is still
inside the data directory. Downloads always take that path.

Compressed copies are written by the `precompress` plugin in `vite.config.js` during
`npm run build`. Watch builds skip it, and the server then sends the plain file.

## Frontend modules

| Module | Responsibility | DOM / WebGL |
|---|---|---|
| `src/main.js` | Scene, settings panel, loading, animation, gallery, AR | yes |
| `src/arinput.js` | AR pointing and gesture maths | no |
| `src/arpanel.js` | Panel shown inside an AR session | yes |
| `src/usd.js` | USD/USDA/USDC/USDZ parsing, variant sets, material-binding fixes | no |
| `src/mtlx.js` | Finds MaterialX-driven inputs, decodes images, creates textures | canvas only |
| `src/mtlxgraph.js` | Compiles and evaluates MaterialX node graphs | no |
| `src/config.js` | Defaults, presets, option tables, limits | no |
| `src/utils.js` | Formatting, matching, safe merging | no |
| `src/thumbstore.js` | Preview images in IndexedDB | storage |
| `src/storage.js` | JSON in localStorage | storage |
| `src/dom.js` | Element helpers | yes |

`usd.js`, `mtlxgraph.js`, `utils.js`, `storage.js`, `arinput.js` and the panel layout in `arpanel.js` have unit tests
that run in plain Node.

The build produces three scripts: the app, three.js (`three-*.js`, so an app update does not
invalidate it) and the area-light tables, which are fetched only for a file with such a light.

## Start-up

1. `main.js` requests `/api/models` at once, before the blocking renderer set-up.
2. Settings are read from localStorage, the renderer, lights and generated environment map are created.
3. Stored previews are read from IndexedDB.
4. The list is processed and the first model is loaded: the one named in `?model=`, otherwise the first in the list.

## Loading a model

```mermaid
flowchart TD
  pick["Model picked"] --> cancel["Cancel the download in flight"]
  cancel --> get["Download, with progress"]
  drop["Local file dropped"] --> prep
  get --> prep["prepareLayers()<br/>detect format, unzip, parse,<br/>fix material bindings, list variant sets"]
  prep --> comp["composeLayers()<br/>three's USDComposer builds the scene graph"]
  comp --> tex["Wait for textures<br/>(and area-light tables if needed)"]
  tex --> mtlx["applyMaterialXFallbacks()<br/>bake inputs the composer left empty"]
  mtlx --> inst["installGroup()<br/>replace old model, centre, rig lights and shadows,<br/>fit camera, start animation"]
  inst --> thumb["Capture a preview if there is none"]
  variant["Variant chosen"] --> comp
```

**Superseded loads.** Every load takes a new `loadToken`. After each asynchronous step the code
compares its token with the current one and stops if the user has moved on. Picking another
model also aborts the download, and baking stops at its next pause.

**Format detection** looks at the leading bytes, not at the extension: `PXR-USDC` is a binary
crate, `PK` a USDZ archive, anything else is read as USDA text.

**USDZ limits.** Entry count and unpacked sizes are checked from the archive's directory before
anything is inflated (`USDZ_LIMITS` in `config.js`).

**Fixes applied to the parsed layers** before composing:

- `propagateStrongBindings()` copies a `strongerThanDescendants` material binding down to the meshes it applies to.
- `skipMaterialSearch()` spares the composer a search through the whole file for every mesh, when the file has no material at all.

If a load fails, the previous model stays on stage with its variants still usable.

## Variants

`prepareLayers()` does all the work that is independent of the selected variant. Its result is
kept as `source.layers` when the file has variant sets, so a switch only runs `composeLayers()`
and the baking step, which has its own cache per file. Files without variant sets keep nothing.

A set whose name looks like an animation selector (`ANIM_SET_RE`) is not composed again. The
option is matched to one of the loaded clips by name, and that clip starts playing.

## MaterialX baking

three's composer follows a texture wired straight into a preview surface. Many exporters
write small MaterialX graphs instead, for example image → HSV → hue shift → RGB → mix. For
those inputs the viewer computes the texture itself:

1. `mtlx.js` finds the mesh's bound material and its surface shader in the parsed file.
2. An input the composer already resolved is skipped. A normal map, or a plain image, is copied as it is.
3. `compileGraph()` turns the graph into a list of nodes in dependency order. Parts without an image are folded to constants.
4. `bakeBlock()` evaluates 2,048 pixels at a time, one typed array per colour component.
5. The result, at most 2048 × 2048, becomes a canvas texture.

Baking pauses every 24 ms so that the page stays responsive. An unknown node leaves the
material as the composer built it and is reported under *Variants → Rendering notes*.
RealityKit-only nodes are approximated by fixed values, also with a note.

To support another node, add a branch to `build()` in `mtlxgraph.js` and a case to
`test/mtlx.test.js`.

## Rendering

The animation loop runs all the time because WebXR needs it, but a frame is drawn only if
something asked for it:

| Call | Use it when | Redraws the shadow map |
|---|---|---|
| `invalidate()` | anything in the scene changed: model, transform, light, setting, animation | yes |
| `invalidateView()` | only the camera or the canvas size changed | no |
| `invalidateShadows()` | an AR change that moves the model (AR draws every frame anyway) | yes |

The shadow map is seen from the key light, so orbiting the camera leaves it valid.
**New code that moves or changes something visible must call `invalidate()`.** With
`invalidateView()` the old shadow would stay on screen. When in doubt, use `invalidate()`.

Lights, ground and shadow frustum scale with the model, so a 2 cm figurine and a 20 m building
both get a usable set-up (`updateModelDependents()`).

## AR session

1. The AR button starts an `immersive-ar` session with hit testing. DOM overlay, hand tracking, light estimation and local floor are optional.
2. Every controller or hand has a hit test along its own ray. The one used last moves the ring over the detected surfaces. Phones have no such pointer: there the ring follows the middle of the view.
3. A press on a surface places the model at real-world scale. On the model it drags it along that surface. Both hands pressed scale and turn it.
4. At the end the desktop camera, clip planes, background and lights are restored. A model that arrived during the session is framed afresh.

What a press does is decided when it **begins** (`pressPointer()`), and placing and buttons act on release. A pinch
jerks the ray as the fingers close, so the spot aimed at before the pinch is the one that counts.

| Part | Where |
|---|---|
| Sessions, pointers, placement, light page | `main.js`, sections "WebXR AR", "AR pointers" and "Panel pages" |
| Picking, dragging, two-handed gesture, clip planes, where the panel floats | `arinput.js` (no DOM, unit-tested) |
| Drawing the panel and finding the button under a ray | `arpanel.js` |

**The panel.** Quest Browser does not show a page's HTML in an AR session, so `#ar-overlay` is visible on phones only.
If the session has no `domOverlayState`, the same text and actions are drawn on a panel in the scene. It is redrawn
only when something on it changes. Its *Light* page edits `settings`, exactly as the sidebar does.

**Shadow and light.** The ground plane lies on the real surface, walls included, and shows only the shadow. The key light
keeps its direction relative to the model, so the shadow falls the same way wherever the model stands.

**Clip planes.** On the desktop they follow the model's size. In AR they come from `arClipPlanes()`; otherwise a
60 m building shrunk to 1.2 m would vanish closer than about 1.8 m.

With *AR lighting: Auto*, the key light follows the brightness reported by the device, if the browser offers light
estimation. Quest is not known to.

**Trying it without a headset.** Meta's emulator [IWER](https://github.com/meta-quest/immersive-web-emulation-runtime)
with `@iwer/sem` imitates a Quest 3 in a scanned room, including controllers, hands and hit testing. It is not a
dependency of this project. It says nothing about frame rate, comfort or how passthrough looks.

## Stored state

Everything is kept in the browser. All reads tolerate missing, blocked or malformed data.

| Where | Key | Content |
|---|---|---|
| localStorage | `usdz-viewer.settings.v1` | Lights, shadows, environment, transform, quality |
| localStorage | `usdz-viewer.sections.v1` | Open sidebar sections |
| localStorage | `usdz-viewer.gallery.v1` | Gallery view, sorting, filter |
| localStorage | `usdz-viewer.playback.v1` | Animation speed and loop mode |
| IndexedDB | `usdz-viewer` / `thumbs` | Preview images by file name, with the file's modification time |
| Cookie | `usdz_session` | Signed expiry date (only with `APP_PASSWORD`) |

## AI usage

**The application contains no AI.** It has no machine-learning model, no call to a language or
vision model, no prompts and no API key. This can be checked in three places:

- The runtime dependencies are Express, Helmet and express-rate-limit; the bundle adds three.js.
- The CSP (`connect-src 'self' blob: data:`) stops the page from contacting any other origin.
- `server.js` makes no outgoing request.

Some features may look like AI but follow fixed rules:

| Feature | What it does |
|---|---|
| Matching a variant to an animation clip | Compares names: equal, then contained, then same position |
| Finding a mesh's material for baking | Compares the trailing parts of the prim path |
| Recolouring materials | Evaluates the arithmetic stored in the file's MaterialX graph |
| Approximating RealityKit nodes | Uses fixed constants from `mtlxgraph.js` |
| Preview images | Screenshots of the rendered model |
| AR surface detection and light estimation | Provided by the headset through WebXR |

An AI feature would change two properties described above: the server would need an outgoing
connection and a secret, and model data could leave the host. Both would belong in SECURITY.md.

## Performance notes

Measured on 25 December 2026 on one Windows desktop, before and after the changes described
here, with generated test files. Treat them as ratios; a headset is much slower in absolute terms.

| Scenario | Before | After | Reason |
|---|---|---|---|
| Scripts and styles on first visit | 1,006 KB | 167 KB (brotli), 201 KB (gzip) | Precompressed; area-light tables on demand |
| Draw calls per frame while orbiting, 1,200 meshes | 2,401 | 1,201 | Shadow map reused |
| Loading a model with two baked 2048² textures | 2.0–2.1 s | 0.3–0.4 s | Block evaluation, each image decoded once |
| Loading 1,200 meshes without materials (30 MB USDA) | 2.2 s | 1.0 s | `skipMaterialSearch()` |
| `GET /api/models`, 2,000 files | 90 ms | 24 ms | One shared collator, one file call per plain file |
| Opening the gallery, 1,500 models | 113 ms | 29 ms | Shared collator, off-screen cards skipped |

Browsers accept brotli only over HTTPS or on `localhost`; plain HTTP on a LAN gets gzip.

The baked textures are byte-identical to those of the previous evaluator, and 15 rendered scenes
(lights, shadows, transforms, animation, area light) matched pixel for pixel.

**Considered and left out**

- *Freezing the matrices of static models* saved 0.15 ms of a 3.6 ms frame with 1,200 meshes, at the risk of stale transforms.
- *Parsing in a worker* would keep the page responsive during large loads, but not make them faster. It needs `worker-src 'self'` in the CSP and a transfer format for the parsed layers. It is the most useful next step if large files are common: parsing and composing still block the page.
- *Compressing model files on the fly* would help only USDA text. USDZ archives mostly hold image data that is already compressed.
