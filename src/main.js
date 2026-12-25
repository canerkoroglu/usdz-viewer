import {
  Scene,
  PerspectiveCamera,
  WebGLRenderer,
  Color,
  Group,
  Box3,
  Sphere,
  Vector3,
  Quaternion,
  Ray,
  HemisphereLight,
  DirectionalLight,
  PointLight,
  BoxGeometry,
  PlaneGeometry,
  RingGeometry,
  ShadowMaterial,
  MeshBasicMaterial,
  Mesh,
  PMREMGenerator,
  SRGBColorSpace,
  PCFShadowMap,
  ColorManagement,
  AnimationMixer,
  FileLoader,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { ARButton } from 'three/addons/webxr/ARButton.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

import {
  STORAGE_KEYS,
  MAX_LOCAL_FILE_BYTES,
  MODEL_EXTENSIONS,
  TONE_MAPPING,
  SHADOW_QUALITY,
  PERF_QUALITY,
  AR_LIGHTING,
  LOOP_MODES,
  DEFAULT_TRANSFORM,
  DEFAULT_SETTINGS,
  LIGHTING_PRESETS,
  ANIM_SET_RE,
} from './config.js';
import {
  clamp,
  deg2rad,
  stepDecimals,
  stepIntensity,
  deepMerge,
  mergeKnown,
  isValidModelEntry,
  foldText,
  compareNames,
  namesMatch,
  extOf,
  formatSize,
  formatTime,
  formatPct,
  relTime,
  describeLoadError,
  materialsOf,
  texturesOf,
} from './utils.js';
import { $, el, isTypingTarget } from './dom.js';
import { loadJSON, saveJSON } from './storage.js';
import { loadAllThumbs, putThumb } from './thumbstore.js';
import { prepareLayers, composeLayers } from './usd.js';
import { applyMaterialXFallbacks } from './mtlx.js';
import { arClipPlanes, layOnSurface, PanelFollower, rayToModel, rayToSurface, surfaceNormal, twoHandChange } from './arinput.js';
import { ARPanel } from './arpanel.js';

import './style.css';

// Deep link: /?model=<filename> opens that model directly (see fetchModels).
const linkedModel = new URLSearchParams(location.search).get('model');
// Exposes window.__viewer (see the end of this file).
const DEBUG = !!import.meta.env?.DEV || new URLSearchParams(location.search).has('debug');

// The model list is requested before the (slow, blocking) renderer set-up below,
// so the answer is usually there by the time it is needed.
const requestModelList = () => fetch('/api/models', { headers: { Accept: 'application/json' }, cache: 'no-store' });
const firstModelList = requestModelList();
firstModelList.catch(() => {}); // reported by fetchModels()

// Gallery view state (grid/list, sort, format filter) — persisted separately
// from the render settings so "Reset all" leaves it alone.
// Saved values are untrusted input: only known keys of the same type are taken.
const gallery = mergeKnown({ view: 'grid', sort: 'name', dir: 'asc', format: 'all' }, loadJSON(STORAGE_KEYS.gallery));
const saveGallery = () => saveJSON(STORAGE_KEYS.gallery, gallery);

// ===========================================================================
// Settings state + persistence
// ===========================================================================
// NOTE: `settings` (and its sub-objects) must only ever be mutated in place —
// the control closures hold references to the sub-objects.
const settings = mergeKnown(structuredClone(DEFAULT_SETTINGS), loadJSON(STORAGE_KEYS.settings));
const saveSettings = () => saveJSON(STORAGE_KEYS.settings, settings);

// ===========================================================================
// Renderer / scene / camera / controls
// ===========================================================================
ColorManagement.enabled = true;

const canvasHolder = $('#canvas-holder');

const renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
renderer.outputColorSpace = SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = PCFShadowMap; // PCFSoftShadowMap was removed in three r186
renderer.shadowMap.autoUpdate = false; // redrawn on demand, see invalidate()
renderer.xr.enabled = true;
// updateStyle=false: never write inline width/height on the canvas — CSS keeps
// it at 100% of its holder, so it can never overflow with a stale inline size.
renderer.setSize(canvasHolder.clientWidth, canvasHolder.clientHeight, false);
canvasHolder.appendChild(renderer.domElement);

// Render-on-demand bookkeeping (see render()): the scene is only drawn while
// `framesToRender` > 0. Anything that changes what's on screen calls
// invalidate(); a few frames are requested so damping and shadow-map updates
// settle. Starts non-zero so the first paint happens.
//
// The shadow map is seen from the key light, not from the camera, so moving the
// camera leaves it valid: camera-only changes call invalidateView() and skip the
// shadow pass, which would otherwise draw every mesh a second time.
let framesToRender = 3;
function invalidateView(frames = 3) {
  if (frames > framesToRender) framesToRender = frames;
}
function invalidateShadows() {
  renderer.shadowMap.needsUpdate = true; // three clears it once the map is drawn
}
function invalidate(frames = 3) {
  invalidateShadows();
  invalidateView(frames);
}

const scene = new Scene();

const camera = new PerspectiveCamera(50, canvasHolder.clientWidth / canvasHolder.clientHeight, 0.01, 1000);
camera.position.set(2.5, 1.8, 2.5);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.target.set(0, 0.5, 0);
controls.update();

// Lightweight, generated IBL (no external HDR download). The generator's GPU
// resources are released once the environment texture exists.
const pmrem = new PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
pmrem.dispose();

// ---- Model hierarchy -------------------------------------------------------
// modelContainer carries the *user* transform (and AR placement). The loaded
// USD group is normalized inside it (centered on XZ, base at y=0).
const modelContainer = new Group();
scene.add(modelContainer);
let currentInner = null; // the loaded USD Group
let modelHalfHeight = 0.5;
let modelRadius = 1; // bounding-sphere radius of the *unscaled* model
const modelSize = new Vector3(); // unscaled W × H × D in metres

// Lights, ground and the shadow frustum scale with the model so that a 2 cm
// figurine and a 20 m building both get a sensible rig.
const modelScaleFactor = () => Math.max(modelRadius * Math.max(modelContainer.scale.x, 0.01), 0.25);
const lightRigScale = () => Math.max(modelScaleFactor(), 1);

// ---- Viewer lights ---------------------------------------------------------
const hemi = new HemisphereLight(0xbfd3ff, 0x20242c, 0.6);
scene.add(hemi);

const keyLight = new DirectionalLight(0xffffff, 2.4);
keyLight.castShadow = true;
keyLight.shadow.mapSize.set(1024, 1024);
keyLight.shadow.bias = -0.0005;
keyLight.shadow.normalBias = 0.02;
scene.add(keyLight);
scene.add(keyLight.target);

const fillLight = new DirectionalLight(0xffffff, 0.7);
scene.add(fillLight);
scene.add(fillLight.target);

const pointLight = new PointLight(0xffffff, 8, 0, 2);
scene.add(pointLight);

// ---- Ground (contact-shadow catcher) --------------------------------------
const groundMat = new ShadowMaterial({ opacity: 0.5 });
groundMat.color = new Color(0x000000);
const groundMesh = new Mesh(new PlaneGeometry(1, 1), groundMat);
groundMesh.receiveShadow = true;
scene.add(groundMesh);

// ---- AR reticle ------------------------------------------------------------
const reticle = new Mesh(new RingGeometry(0.06, 0.08, 32).rotateX(-Math.PI / 2), new MeshBasicMaterial({ color: 0x4c8dff }));
reticle.matrixAutoUpdate = false;
reticle.visible = false;
scene.add(reticle);

// ===========================================================================
// Apply functions — push `settings` into the scene
// ===========================================================================
const _bgColor = new Color();
function applyEnvironment() {
  if (!ar.active) scene.background = _bgColor.set(settings.env.background);
  renderer.toneMapping = (TONE_MAPPING[settings.env.toneMapping] || TONE_MAPPING.neutral).value;
  renderer.toneMappingExposure = settings.env.exposure;
  scene.environmentIntensity = settings.env.envIntensity;
  invalidate();
}

function applyLighting() {
  hemi.visible = settings.ambient.enabled;
  hemi.intensity = settings.ambient.intensity;
  hemi.color.set(settings.ambient.sky);
  hemi.groundColor.set(settings.ambient.ground);

  keyLight.visible = settings.key.enabled;
  keyLight.intensity = settings.key.intensity;
  keyLight.color.set(settings.key.color);

  fillLight.visible = settings.fill.enabled;
  fillLight.intensity = settings.fill.intensity;
  fillLight.color.set(settings.fill.color);

  pointLight.visible = settings.point.enabled;
  pointLight.intensity = settings.point.intensity;
  pointLight.color.set(settings.point.color);
  pointLight.position.set(settings.point.x, settings.point.y, settings.point.z);
  pointLight.distance = settings.point.distance;
  pointLight.decay = settings.point.decay;

  updateLightRig();
  if (ar.active) applyARLighting();
  invalidate();
}

// Directional lights are positioned relative to the model's size and aimed at
// its center, so the shadow camera always sits outside the model.
function updateLightRig() {
  const c = modelContainer.position;
  const s = lightRigScale();
  keyLight.position.set(settings.key.x * s, settings.key.y * s, settings.key.z * s);
  keyLight.target.position.set(c.x, c.y + modelHalfHeight * modelContainer.scale.y, c.z);
  keyLight.target.updateMatrixWorld();
  fillLight.position.set(settings.fill.x * s, settings.fill.y * s, settings.fill.z * s);
  if (ar.active) {
    // In a room the model can stand anywhere: light it from the same side everywhere.
    keyLight.position.add(c);
    fillLight.position.add(c);
  }
  fillLight.target.position.copy(keyLight.target.position);
  fillLight.target.updateMatrixWorld();
}

let _shadowsWereEnabled = null;
function applyShadows() {
  const enabled = settings.shadow.enabled;
  renderer.shadowMap.enabled = enabled;
  keyLight.castShadow = enabled;
  const q = SHADOW_QUALITY[settings.shadow.quality] || SHADOW_QUALITY.medium;
  if (keyLight.shadow.mapSize.width !== q.size) {
    keyLight.shadow.mapSize.set(q.size, q.size);
    if (keyLight.shadow.map) {
      keyLight.shadow.map.dispose();
      keyLight.shadow.map = null; // force regeneration at new resolution
    }
  }
  keyLight.shadow.bias = settings.shadow.bias;
  updateShadowCamera(); // frustum + scale-aware normal bias
  groundMesh.receiveShadow = settings.ground.receive;
  // Toggling shadow support on/off at runtime needs the shaders recompiled,
  // otherwise the ground ShadowMaterial keeps sampling the retained shadow map.
  if (_shadowsWereEnabled !== enabled) {
    _shadowsWereEnabled = enabled;
    scene.traverse((o) => {
      for (const m of materialsOf(o)) m.needsUpdate = true;
    });
  }
  invalidate();
}

function applyGround() {
  groundMesh.visible = settings.ground.enabled && (!ar.active || ar.placed);
  groundMat.opacity = settings.ground.opacity;
  groundMat.color.set(settings.ground.color);
  groundMesh.receiveShadow = settings.ground.receive;
  updateGroundFollow();
  invalidate();
}

// The ground follows the model's base and is sized relative to the model. In AR
// it lies on the real surface, just large enough for the shadow (it is blended
// over the camera image, so every covered pixel costs time).
const _level = new Quaternion();
function updateGroundFollow() {
  const c = modelContainer.position;
  groundMesh.position.set(c.x, c.y, c.z);
  layOnSurface(ar.active ? ar.placeQuat : _level, groundMesh.quaternion);
  const s = clamp(settings.ground.size, 0.5, ar.active ? AR_GROUND_SIZE : Infinity) * modelScaleFactor();
  groundMesh.scale.set(s, s, 1);
}

function updateShadowCamera() {
  const R = Math.max(modelScaleFactor(), 0.5);
  const cam = keyLight.shadow.camera;
  cam.left = -R * 1.6;
  cam.right = R * 1.6;
  cam.top = R * 1.6;
  cam.bottom = -R * 1.6;
  cam.near = 0.05;
  cam.far = R * 30 + 30;
  cam.updateProjectionMatrix();
  // Normal bias is a world-space offset, so it has to follow the shadow texel
  // size (frustum / map resolution): otherwise large models get acne and tiny
  // ones get detached shadows. Reference texel = R 0.5 at a 1024 map.
  const texel = (R * 3.2) / keyLight.shadow.mapSize.width;
  keyLight.shadow.normalBias = settings.shadow.normalBias * (texel / (1.6 / 1024));
}

// Everything that depends on the model's world size/position.
function updateModelDependents() {
  updateGroundFollow();
  updateLightRig();
  updateShadowCamera();
  if (ar.active) applyARClip();
  invalidateShadows();
}

function applyTransform() {
  if (ar.active && ar.placed) {
    applyARPlacement();
    return;
  }
  const t = settings.transform;
  modelContainer.position.set(t.px, t.py, t.pz);
  modelContainer.rotation.set(deg2rad(t.rx), deg2rad(t.ry), deg2rad(t.rz));
  modelContainer.scale.setScalar(t.scale);
  updateModelDependents();
  invalidate();
}

function applyPerformance({ force = false } = {}) {
  if (renderer.xr.isPresenting) return; // the headset sets the size; three puts the canvas back afterwards
  const q = PERF_QUALITY[settings.performance.quality] || PERF_QUALITY.medium;
  const ratio = Math.min(window.devicePixelRatio || 1, q.pixelRatio);
  // Setting it reallocates the drawing buffer even when nothing changed.
  if (force || renderer.getPixelRatio() !== ratio) renderer.setPixelRatio(ratio);
  resizeToDisplay(); // re-match the drawing buffer to the new pixel ratio
  invalidateView();
}

function applyAll() {
  applyEnvironment();
  applyLighting();
  applyShadows();
  applyGround();
  applyTransform();
  applyPerformance();
}

// ===========================================================================
// Control factory (config-driven UI)
// ===========================================================================
const ui = {}; // id -> { refresh() }

function addGroupTitle(parent, text) {
  parent.appendChild(el('div', 'ctrl-group-title', text));
}

function addSlider(parent, { id, label, min, max, step, get, set, unit }) {
  const wrap = el('div', 'ctrl');
  const row = el('div', 'ctrl-row');
  const lab = el('label', 'ctrl-label', label);
  lab.htmlFor = id;
  const val = el('span', 'ctrl-value');
  row.append(lab, val);
  const input = document.createElement('input');
  input.type = 'range';
  input.id = id;
  input.min = min;
  input.max = max;
  input.step = step;
  const dec = stepDecimals(step);
  const fmt = (v) => `${Number(v).toFixed(dec)}${unit || ''}`;
  const refresh = () => {
    const v = get();
    input.value = v;
    val.textContent = fmt(v);
  };
  input.addEventListener('input', () => {
    const v = parseFloat(input.value);
    set(v);
    val.textContent = fmt(v);
    saveSettings();
  });
  wrap.append(row, input);
  parent.append(wrap);
  ui[id] = { refresh };
  refresh();
}

function addToggle(parent, { id, label, get, set }) {
  const row = el('div', 'ctrl-row');
  const lab = el('label', 'ctrl-label', label);
  lab.htmlFor = id;
  const sw = el('label', 'switch');
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.id = id;
  const track = el('span', 'track');
  sw.append(input, track);
  const refresh = () => {
    input.checked = !!get();
  };
  input.addEventListener('change', () => {
    set(input.checked);
    saveSettings();
  });
  row.append(lab, sw);
  parent.append(row);
  ui[id] = { refresh };
  refresh();
}

function addSelect(parent, { id, label, options, get, set }) {
  const wrap = el('div', 'ctrl');
  if (label) {
    const row = el('div', 'ctrl-row');
    const lab = el('label', 'ctrl-label', label);
    lab.htmlFor = id;
    row.append(lab);
    wrap.append(row);
  }
  const select = document.createElement('select');
  select.id = id;
  for (const opt of options) {
    const o = document.createElement('option');
    o.value = opt.value;
    o.textContent = opt.label;
    select.append(o);
  }
  const refresh = () => {
    select.value = get();
  };
  select.addEventListener('change', () => {
    set(select.value);
    saveSettings();
  });
  wrap.append(select);
  parent.append(wrap);
  ui[id] = { refresh };
  refresh();
}

function addColor(parent, { id, label, get, set }) {
  const row = el('div', 'ctrl-row');
  const lab = el('label', 'ctrl-label', label);
  lab.htmlFor = id;
  const input = document.createElement('input');
  input.type = 'color';
  input.id = id;
  const refresh = () => {
    input.value = get();
  };
  input.addEventListener('input', () => {
    set(input.value);
    saveSettings();
  });
  row.append(lab, input);
  parent.append(row);
  ui[id] = { refresh };
  refresh();
}

function addButtons(parent, buttons, cols = 2) {
  const grid = el('div', cols === 3 ? 'btn-grid-3' : 'btn-grid');
  for (const b of buttons) {
    const btn = el('button', `btn ${b.cls || ''}`.trim(), b.label);
    btn.type = 'button';
    btn.addEventListener('click', b.onClick);
    if (b.id) btn.id = b.id;
    if (b.title) btn.title = b.title;
    for (const [k, v] of Object.entries(b.data || {})) btn.dataset[k] = v;
    grid.append(btn);
  }
  parent.append(grid);
}

function refreshPresetButtons() {
  document.querySelectorAll('#sec-presets [data-preset]').forEach((b) => {
    const on = b.dataset.preset === settings.preset;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function refreshAllControls() {
  for (const k of Object.keys(ui)) ui[k].refresh?.();
  refreshPresetButtons();
  refreshARPanel();
}

// A settings getter/setter helper that also applies + is concise.
const bind = (obj, key, applyFn) => ({
  get: () => obj[key],
  set: (v) => {
    obj[key] = v;
    applyFn();
  },
});

// Manual lighting/shadow/environment edits mean the scene no longer matches a
// named preset — drop the highlight.
const asCustom = (applyFn) => () => {
  if (settings.preset !== 'custom') {
    settings.preset = 'custom';
    refreshPresetButtons();
  }
  applyFn();
};

// ===========================================================================
// Build settings panel
// ===========================================================================
function buildSettingsUI() {
  // ---- Presets ----
  const presets = $('#sec-presets');
  addGroupTitle(presets, 'Lighting presets');
  addButtons(
    presets,
    Object.keys(LIGHTING_PRESETS).map((key) => ({
      label: key.charAt(0).toUpperCase() + key.slice(1),
      data: { preset: key },
      onClick: () => applyLightingPreset(key),
    })),
    2
  );

  // ---- Lighting ----
  const light = $('#sec-lighting');
  const L = asCustom(applyLighting);
  addGroupTitle(light, 'Ambient / Hemisphere');
  addToggle(light, { id: 'amb-en', label: 'Enabled', ...bind(settings.ambient, 'enabled', L) });
  addSlider(light, { id: 'amb-int', label: 'Intensity', min: 0, max: 4, step: 0.05, ...bind(settings.ambient, 'intensity', L) });
  addColor(light, { id: 'amb-sky', label: 'Sky color', ...bind(settings.ambient, 'sky', L) });
  addColor(light, { id: 'amb-gnd', label: 'Ground color', ...bind(settings.ambient, 'ground', L) });

  addGroupTitle(light, 'Key light (casts shadows)');
  addToggle(light, { id: 'key-en', label: 'Enabled', ...bind(settings.key, 'enabled', L) });
  addSlider(light, { id: 'key-int', label: 'Intensity', min: 0, max: 10, step: 0.05, ...bind(settings.key, 'intensity', L) });
  addColor(light, { id: 'key-col', label: 'Color', ...bind(settings.key, 'color', L) });
  addSlider(light, { id: 'key-x', label: 'Position X', min: -12, max: 12, step: 0.1, ...bind(settings.key, 'x', L) });
  addSlider(light, { id: 'key-y', label: 'Position Y', min: -12, max: 12, step: 0.1, ...bind(settings.key, 'y', L) });
  addSlider(light, { id: 'key-z', label: 'Position Z', min: -12, max: 12, step: 0.1, ...bind(settings.key, 'z', L) });

  addGroupTitle(light, 'Fill light');
  addToggle(light, { id: 'fill-en', label: 'Enabled', ...bind(settings.fill, 'enabled', L) });
  addSlider(light, { id: 'fill-int', label: 'Intensity', min: 0, max: 6, step: 0.05, ...bind(settings.fill, 'intensity', L) });
  addColor(light, { id: 'fill-col', label: 'Color', ...bind(settings.fill, 'color', L) });
  addSlider(light, { id: 'fill-x', label: 'Position X', min: -12, max: 12, step: 0.1, ...bind(settings.fill, 'x', L) });
  addSlider(light, { id: 'fill-y', label: 'Position Y', min: -12, max: 12, step: 0.1, ...bind(settings.fill, 'y', L) });
  addSlider(light, { id: 'fill-z', label: 'Position Z', min: -12, max: 12, step: 0.1, ...bind(settings.fill, 'z', L) });
  light.appendChild(el('div', 'muted', 'Key/fill positions are relative to the model size, so the rig works for tiny and huge models alike.'));

  addGroupTitle(light, 'Point light');
  addToggle(light, { id: 'pt-en', label: 'Enabled', ...bind(settings.point, 'enabled', L) });
  addSlider(light, { id: 'pt-int', label: 'Intensity', min: 0, max: 100, step: 1, ...bind(settings.point, 'intensity', L) });
  addColor(light, { id: 'pt-col', label: 'Color', ...bind(settings.point, 'color', L) });
  addSlider(light, { id: 'pt-x', label: 'Position X', min: -12, max: 12, step: 0.1, ...bind(settings.point, 'x', L) });
  addSlider(light, { id: 'pt-y', label: 'Position Y', min: -12, max: 12, step: 0.1, ...bind(settings.point, 'y', L) });
  addSlider(light, { id: 'pt-z', label: 'Position Z', min: -12, max: 12, step: 0.1, ...bind(settings.point, 'z', L) });
  addSlider(light, { id: 'pt-dist', label: 'Distance (0=∞)', min: 0, max: 50, step: 0.5, ...bind(settings.point, 'distance', L) });
  addSlider(light, { id: 'pt-decay', label: 'Decay', min: 0, max: 4, step: 0.1, ...bind(settings.point, 'decay', L) });

  // ---- Shadows ----
  const shadow = $('#sec-shadows');
  const S = asCustom(applyShadows);
  addToggle(shadow, { id: 'sh-en', label: 'Shadows enabled', ...bind(settings.shadow, 'enabled', S) });
  addSelect(shadow, {
    id: 'sh-q',
    label: 'Quality',
    options: Object.entries(SHADOW_QUALITY).map(([k, v]) => ({ value: k, label: `${v.label} (${v.size})` })),
    ...bind(settings.shadow, 'quality', S),
  });
  addSlider(shadow, { id: 'sh-bias', label: 'Bias', min: -0.005, max: 0.005, step: 0.0001, ...bind(settings.shadow, 'bias', S) });
  addSlider(shadow, { id: 'sh-nbias', label: 'Normal bias', min: 0, max: 0.2, step: 0.005, ...bind(settings.shadow, 'normalBias', S) });
  shadow.appendChild(el('div', 'muted', 'Tip: the contact shadow is subtle on very dark backgrounds — raise Ground → Opacity or lighten the Background to see it clearly.'));

  // ---- Environment ----
  const env = $('#sec-environment');
  const E = asCustom(applyEnvironment);
  addColor(env, { id: 'env-bg', label: 'Background', ...bind(settings.env, 'background', E) });
  addSelect(env, {
    id: 'env-tm',
    label: 'Tone mapping',
    options: Object.entries(TONE_MAPPING).map(([k, v]) => ({ value: k, label: v.label })),
    ...bind(settings.env, 'toneMapping', E),
  });
  addSlider(env, { id: 'env-exp', label: 'Exposure', min: 0, max: 2, step: 0.01, ...bind(settings.env, 'exposure', E) });
  addSlider(env, { id: 'env-ei', label: 'Environment intensity', min: 0, max: 3, step: 0.05, ...bind(settings.env, 'envIntensity', E) });

  // ---- Ground ----
  const ground = $('#sec-ground');
  addToggle(ground, { id: 'gr-en', label: 'Ground enabled', ...bind(settings.ground, 'enabled', applyGround) });
  addToggle(ground, {
    id: 'gr-recv',
    label: 'Receive shadows',
    ...bind(settings.ground, 'receive', () => {
      applyGround();
      applyShadows();
    }),
  });
  addSlider(ground, { id: 'gr-op', label: 'Opacity', min: 0, max: 1, step: 0.02, ...bind(settings.ground, 'opacity', applyGround) });
  addSlider(ground, { id: 'gr-size', label: 'Size (× model)', min: 1, max: 40, step: 0.5, ...bind(settings.ground, 'size', applyGround) });
  addColor(ground, { id: 'gr-col', label: 'Shadow color', ...bind(settings.ground, 'color', applyGround) });

  // ---- Model transform ----
  const model = $('#sec-model');
  addGroupTitle(model, 'Position');
  addSlider(model, { id: 'tr-px', label: 'X', min: -10, max: 10, step: 0.05, ...bind(settings.transform, 'px', applyTransform) });
  addSlider(model, { id: 'tr-py', label: 'Y', min: -10, max: 10, step: 0.05, ...bind(settings.transform, 'py', applyTransform) });
  addSlider(model, { id: 'tr-pz', label: 'Z', min: -10, max: 10, step: 0.05, ...bind(settings.transform, 'pz', applyTransform) });
  addGroupTitle(model, 'Rotation (degrees)');
  addSlider(model, { id: 'tr-rx', label: 'X', min: -180, max: 180, step: 1, ...bind(settings.transform, 'rx', applyTransform) });
  addSlider(model, { id: 'tr-ry', label: 'Y', min: -180, max: 180, step: 1, ...bind(settings.transform, 'ry', applyTransform) });
  addSlider(model, { id: 'tr-rz', label: 'Z', min: -180, max: 180, step: 1, ...bind(settings.transform, 'rz', applyTransform) });
  addGroupTitle(model, 'Scale');
  addSlider(model, { id: 'tr-sc', label: 'Uniform', min: 0.05, max: 5, step: 0.05, ...bind(settings.transform, 'scale', applyTransform) });
  addButtons(
    model,
    [
      { label: 'Reset transform', onClick: resetTransform },
      { label: 'Center model', onClick: centerModel },
      { label: 'Fit camera', title: 'Shortcut: F or double-click the viewer', onClick: () => fitCameraToObject(modelContainer) },
    ],
    3
  );

  // ---- Performance ----
  const perf = $('#sec-performance');
  addSelect(perf, {
    id: 'perf-q',
    label: 'Render quality (Quest-friendly = Medium)',
    options: Object.entries(PERF_QUALITY).map(([k, v]) => ({ value: k, label: `${v.label} (×${v.pixelRatio})` })),
    ...bind(settings.performance, 'quality', applyPerformance),
  });

  // ---- AR ----
  const arSec = $('#sec-ar');
  addSelect(arSec, {
    id: 'ar-light',
    label: 'AR lighting',
    options: Object.entries(AR_LIGHTING).map(([k, v]) => ({ value: k, label: v.label })),
    ...bind(settings.ar, 'lighting', () => {
      if (ar.active) applyARLighting();
    }),
  });
  arSec.appendChild(el('div', 'muted', 'AR lighting adjusts the viewer lights for passthrough. "Auto" uses WebXR light estimation when the device exposes it, otherwise a neutral fallback.'));

  refreshPresetButtons();
}

// Remember which settings sections are expanded.
function persistSections() {
  const state = loadJSON(STORAGE_KEYS.sections);
  document.querySelectorAll('#settings-panel details.section').forEach((d) => {
    const key = d.querySelector('.section-body')?.id;
    if (!key) return;
    if (key in state) d.open = !!state[key];
    d.addEventListener('toggle', () => {
      state[key] = d.open;
      saveJSON(STORAGE_KEYS.sections, state);
    });
  });
}

// ===========================================================================
// Presets, transform actions
// ===========================================================================
const DEFAULT_LIGHTING = Object.fromEntries(['env', 'ambient', 'key', 'fill', 'point', 'shadow'].map((section) => [section, DEFAULT_SETTINGS[section]]));
function applyLightingPreset(key) {
  const p = key === 'default' ? DEFAULT_LIGHTING : LIGHTING_PRESETS[key];
  if (!p) return;
  deepMerge(settings, p);
  settings.preset = key;
  applyAll();
  refreshAllControls();
  saveSettings();
}

// Reset the per-model transform (sidebar + AR adjustments). Mutates
// settings.transform in place — the controls hold a reference to it.
function resetModelTransform({ unplaceAR = false } = {}) {
  Object.assign(settings.transform, DEFAULT_TRANSFORM);
  ar.yaw = 0;
  ar.scaleMul = 1;
  if (unplaceAR) ar.placed = false;
}

function resetTransform() {
  resetModelTransform();
  applyTransform();
  refreshAllControls();
  saveSettings();
  fitCameraToObject(modelContainer);
}

function centerModel() {
  if (currentInner) normalizeModel(currentInner);
  settings.transform.px = 0;
  settings.transform.py = 0;
  settings.transform.pz = 0;
  applyTransform();
  refreshAllControls();
  saveSettings();
  fitCameraToObject(modelContainer);
}

function resetAllSettings() {
  // Mutate in place (deep) rather than reassigning `settings`, so the control
  // get/set closures — which captured references to the sub-objects — stay live.
  deepMerge(settings, structuredClone(DEFAULT_SETTINGS));
  applyAll();
  refreshAllControls();
  saveSettings();
  fitCameraToObject(modelContainer);
}

// ===========================================================================
// Model loading
// ===========================================================================
const _box = new Box3();
const _sphere = new Sphere();
let embeddedLights = [];
let loadedModelName = null; // what is actually displayed (may differ from the list selection after a failed load)

function normalizeModel(group) {
  // Measure the model on its own: a parent's transform (the model container)
  // must neither offset the centring nor scale the recorded size.
  const parent = group.parent;
  parent?.remove(group);
  group.position.set(0, 0, 0);
  group.updateMatrixWorld(true);
  _box.setFromObject(group);
  if (!_box.isEmpty()) {
    const center = _box.getCenter(new Vector3());
    const size = _box.getSize(new Vector3());
    group.position.x = -center.x;
    group.position.z = -center.z;
    group.position.y = -_box.min.y;
    modelSize.copy(size);
    modelHalfHeight = Math.max(size.y / 2, 0.01);
    modelRadius = Math.max(0.5 * Math.hypot(size.x, size.y, size.z), 0.25);
  }
  parent?.add(group);
}

function disposeMaterial(material) {
  for (const t of texturesOf(material)) t.dispose();
  material.dispose();
}

function disposeGroup(group) {
  group.traverse((o) => {
    o.geometry?.dispose();
    materialsOf(o).forEach(disposeMaterial);
    if (o.isSkinnedMesh) o.skeleton?.dispose(); // frees the bone DataTexture
  });
}

function disposeCurrentModel() {
  if (!currentInner) return;
  teardownAnimation();
  modelContainer.remove(currentInner);
  disposeGroup(currentInner);
  currentInner = null;
  embeddedLights = [];
  renderEmbeddedList();
  invalidate();
}

function detectEmbeddedLights(group) {
  embeddedLights = [];
  group.traverse((o) => {
    if (o.isLight) {
      embeddedLights.push({ light: o, name: o.name || o.type, originalIntensity: o.intensity, enabled: true });
    }
  });
  renderEmbeddedList();
}

function fitCameraToObject(object3d, offset = 1.2) {
  if (ar.active) {
    ar.refit = true; // the headset drives the camera: frame the model once AR ends
    return;
  }
  resizeToDisplay(); // ensure camera.aspect matches the current viewport before fitting
  _box.setFromObject(object3d);
  if (_box.isEmpty()) return;
  _box.getBoundingSphere(_sphere);
  const center = _sphere.center;
  const r = Math.max(_sphere.radius, 0.001);
  const vFov = (camera.fov * Math.PI) / 180;
  // Distance so the bounding sphere fits the vertical FOV, widened for narrow
  // (portrait) viewports so the model never clips horizontally.
  let dist = r / Math.sin(vFov / 2);
  if (camera.aspect < 1) dist /= camera.aspect;
  dist *= offset;
  const dir = new Vector3(1, 0.6, 1).normalize();
  camera.position.copy(center).addScaledVector(dir, dist);
  camera.near = Math.max(r * 0.05, 0.0005); // ~6.5k:1 far/near keeps the 24-bit depth buffer precise (no z-fighting)
  camera.far = dist * 100 + r * 40;
  camera.updateProjectionMatrix();
  controls.target.copy(center);
  controls.minDistance = r * 0.2;
  controls.maxDistance = dist * 12;
  controls.update();
  invalidateView();
}

// Put a parsed USD group on stage: replaces the current model, normalizes it,
// enables shadows, re-rigs lights/ground/shadow frustum, and frames the camera.
function installGroup(group, displayName, meta = {}) {
  disposeCurrentModel();
  normalizeModel(group);
  // Shadows on every mesh; anisotropic filtering so textures stay sharp at
  // grazing angles (4 is a Quest-friendly level).
  const aniso = Math.min(4, renderer.capabilities.getMaxAnisotropy());
  const seenTex = new Set();
  group.traverse((o) => {
    if (!o.isMesh) return;
    o.castShadow = true;
    o.receiveShadow = true;
    for (const m of materialsOf(o)) {
      for (const t of texturesOf(m)) {
        if (seenTex.has(t)) continue;
        seenTex.add(t);
        if (t.anisotropy < aniso) {
          t.anisotropy = aniso;
          t.needsUpdate = true;
        }
      }
    }
  });
  modelContainer.add(group);
  currentInner = group;
  detectEmbeddedLights(group);
  applyTransform(); // also re-rigs lights, ground and the shadow camera for the new size
  applyGround();
  if (!meta.keepCamera) fitCameraToObject(modelContainer);
  setupAnimation(group);
  renderModelInfo(displayName, group, meta);
  if (ar.active) {
    modelContainer.visible = ar.placed;
    showARPrompt();
  } else if (meta.thumbKey) maybeRequestThumbnail(meta.thumbKey, meta.thumbVersion);
  loadedModelName = displayName;
  setCurrentModelName(displayName);
  setLoading(false);
  invalidate();
}

// The server answers 401 once the password session has expired: go back to
// the sign-in page, which returns here (same model) afterwards.
function redirectToLogin() {
  location.assign(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
}

function onLoadFailed(err, name, token) {
  if (token !== loadToken) return;
  if (err?.response?.status === 401) return redirectToLogin();
  console.error('Model load failed:', err);
  setLoading(false);
  showError(describeLoadError(err, name));
  // Keep the UI consistent with what is really on stage.
  activeModelName = loadedModelName;
  setUrlModel(models.some((m) => m.name === loadedModelName) ? loadedModelName : null);
  renderModelList();
  renderVariantsUI(); // the displayed model's variants (hidden while the failed load ran)
  if (!currentInner) showEmpty('Nothing loaded', 'Pick another model, or drop a USD file here.');
}

// ---- USD parsing ------------------------------------------------------------
// The format-level work (layers, variants, binding strength) lives in usd.js.

// The tables area lights are shaded with make up a third of three's code size
// and few files contain such a light, so they are fetched when one shows up.
let areaLightTables = null;
function loadAreaLightTables() {
  areaLightTables ??= import('three/addons/lights/RectAreaLightUniformsLib.js')
    .then(({ RectAreaLightUniformsLib }) => RectAreaLightUniformsLib.init())
    .catch((e) => {
      areaLightTables = null; // retry with the next model
      console.warn('Area lights are unavailable:', e);
    });
  return areaLightTables;
}

function hasAreaLight(group) {
  let found = false;
  group.traverse((o) => {
    if (o.isRectAreaLight) found = true;
  });
  return found;
}

// Parsing and composing block the main thread: let "Loading…" paint first.
const nextPaint = () => new Promise((r) => setTimeout(r, 20));

// Compose prepared layers and wait for the textures. `bakeCache` holds MaterialX
// bakes for this one source file; status messages are dropped once `token` is
// superseded.
async function buildModel(layers, { selections = {}, bakeCache, token }) {
  const { group, ready } = composeLayers(layers, selections);
  if (DEBUG) _lastParsedData = layers.data;
  await Promise.all([ready, hasAreaLight(group) && loadAreaLightTables()]);
  let notes = [];
  // Materials driven by MaterialX node graphs (procedural recolours etc.) are
  // beyond the composer; bake them to textures so variants render correctly.
  try {
    const effective = Object.fromEntries(layers.variants.map((v) => [v.name, selections[v.name] || v.selected]));
    const isStale = () => token !== loadToken;
    const onStatus = (msg) => {
      if (!isStale()) setLoading(true, msg);
    };
    const baked = await applyMaterialXFallbacks(group, layers.data?.specsByPath, layers.assets, effective, layers.basePath, { onStatus, cache: bakeCache, isStale });
    notes = baked.notes;
    if (baked.applied) console.info(`MaterialX: baked ${baked.applied} texture map${baked.applied === 1 ? '' : 's'} the composer could not resolve.`);
    for (const note of notes) console.info('MaterialX:', note);
  } catch (e) {
    console.warn('MaterialX fallback failed:', e);
  }
  return { group, notes };
}

// The source of the model on stage, kept so variants can be switched without a
// re-download or a re-parse (`layers` stays null for files without variants, so
// their memory is freed). Replaced only once another model has parsed
// successfully, so a failed load leaves the displayed model's variants usable.
const source = { layers: null, name: null, meta: null, variants: [], selections: {}, notes: [], bakeCache: new Map() };
let _lastParsedData = null; // root layer of the last compose (debug hook only)
function rememberSource(layers, name, meta, notes, bakeCache) {
  const { variants } = layers;
  source.notes = notes;
  source.layers = variants.length ? layers : null;
  source.name = name;
  source.meta = meta;
  source.variants = variants;
  source.selections = Object.fromEntries(variants.map((v) => [v.name, v.selected]));
  source.bakeCache = bakeCache;
  renderVariantsUI();
}

// The model download in flight. Picking another model cancels it, so the new
// one does not have to share the connection with a file nobody waits for.
let download = null; // { url, loader }
function cancelDownload() {
  download?.loader.abort();
  download = null;
}
async function downloadModel(url, onProgress) {
  if (download?.url !== url) {
    cancelDownload();
    download = { url, loader: new FileLoader().setResponseType('arraybuffer') };
  }
  const current = download;
  try {
    return await current.loader.loadAsync(url, onProgress);
  } finally {
    if (download === current) download = null;
  }
}

let loadToken = 0;
async function loadModel(model) {
  const token = ++loadToken;
  hideVariantsUI(); // switching the old model's variants now would cancel this load
  setLoading(true, `Loading ${model.name}…`);
  clearError();
  hideEmpty();
  try {
    const buffer = await downloadModel(model.url, (e) => {
      if (token === loadToken) setLoading(true, `Loading ${model.name}…${formatPct(e)}`);
    });
    if (token !== loadToken) return; // a newer selection superseded this one
    setLoading(true, `Preparing ${model.name}…`);
    await nextPaint();
    if (token !== loadToken) return;
    const layers = prepareLayers(buffer);
    const bakeCache = new Map();
    const { group, notes } = await buildModel(layers, { bakeCache, token });
    if (token !== loadToken) {
      disposeGroup(group);
      return;
    }
    const meta = { size: model.size, extension: model.extension, thumbKey: model.name, thumbVersion: model.modified };
    rememberSource(layers, model.name, meta, notes, bakeCache); // before install so Model info sees the sets
    installGroup(group, model.name, meta);
  } catch (err) {
    onLoadFailed(err, model.name, token);
  }
}

// Re-compose the current model with a different variant selection.
async function applyVariant(setName, option) {
  if (!source.layers) return;
  const set = source.variants.find((v) => v.name === setName);
  // Animation-like variant sets switch the playing clip instantly (three has
  // already loaded every clip, so re-composing would change nothing anyway).
  if (set && ANIM_SET_RE.test(setName) && anim.clips.length > 1) {
    const idx = resolveClipIndex(set, option);
    if (idx >= 0) {
      source.selections = { ...source.selections, [setName]: option };
      playClip(idx);
      ui[`var-${source.variants.indexOf(set)}`]?.refresh?.();
      return;
    }
  }
  const token = ++loadToken;
  const prevSelections = source.selections;
  source.selections = { ...source.selections, [setName]: option };
  setLoading(true, `Switching ${setName} → ${option}…`);
  clearError();
  try {
    await nextPaint();
    if (token !== loadToken) return;
    const { group, notes } = await buildModel(source.layers, { selections: source.selections, bakeCache: source.bakeCache, token });
    if (token !== loadToken) {
      disposeGroup(group);
      return;
    }
    source.notes = notes;
    renderVariantsUI();
    installGroup(group, source.name, { ...source.meta, thumbKey: undefined, keepCamera: true });
  } catch (err) {
    if (token === loadToken) {
      // Keep the controls in step with what is still on stage.
      source.selections = prevSelections;
      renderVariantsUI();
    }
    onLoadFailed(err, source.name, token);
  }
}

function renderVariantsUI() {
  const sec = $('#sec-variants');
  const details = $('#details-variants');
  sec.innerHTML = '';
  for (const k of Object.keys(ui)) if (k.startsWith('var-')) delete ui[k];
  const sets = source.variants;
  if (!sets.length) {
    details.hidden = true;
    return;
  }
  details.hidden = false;
  $('#variants-count').textContent = String(sets.length);
  sec.append(el('div', 'muted', 'Variant sets defined in the USD file. Switching re-composes the model from the file already downloaded; the camera stays put.'));
  if (source.notes.length) {
    const box = el('div', 'muted');
    box.textContent = 'Rendering notes: ' + source.notes.join(' · ');
    sec.append(box);
  }
  sets.forEach((v, i) => {
    addSelect(sec, {
      id: `var-${i}`,
      label: v.name,
      options: v.options.map((o) => ({ value: o, label: o })),
      get: () => source.selections[v.name] || v.selected,
      set: (val) => applyVariant(v.name, val),
    });
  });
}
function hideVariantsUI() {
  $('#details-variants').hidden = true;
}

// Preview a file from the user's machine without uploading it anywhere.
async function loadLocalFile(file) {
  if (!MODEL_EXTENSIONS.includes(extOf(file.name))) {
    showError(`"${file.name}" is not a USD file (.usd, .usda, .usdc or .usdz).`);
    return;
  }
  if (file.size > MAX_LOCAL_FILE_BYTES) {
    showError(`"${file.name}" is too large to preview in the browser (${formatSize(file.size)}; limit ${formatSize(MAX_LOCAL_FILE_BYTES)}).`);
    return;
  }
  const token = ++loadToken;
  cancelDownload();
  if (genState.running) genState.cancel = true;
  const name = `${file.name} (local file)`;
  hideVariantsUI();
  setLoading(true, `Reading ${file.name}…`);
  clearError();
  hideEmpty();
  try {
    const buffer = await file.arrayBuffer();
    await nextPaint();
    if (token !== loadToken) return;
    const layers = prepareLayers(buffer);
    const bakeCache = new Map();
    const { group, notes } = await buildModel(layers, { bakeCache, token });
    if (token !== loadToken) {
      disposeGroup(group);
      return;
    }
    activeModelName = null; // not one of the server models
    resetModelTransform({ unplaceAR: true });
    refreshAllControls();
    renderModelList();
    setUrlModel(null); // a local file has no shareable server URL
    const meta = { size: file.size, extension: extOf(file.name) };
    rememberSource(layers, name, meta, notes, bakeCache);
    installGroup(group, name, meta);
  } catch (err) {
    onLoadFailed(err, file.name, token);
  }
}

// ===========================================================================
// Animation playback (USD time samples / skeletal clips → AnimationMixer)
// ===========================================================================
// Frame timing from the animation-loop timestamp (THREE.Clock is deprecated in
// r186, and a hidden tab must not produce one giant delta when it resumes).
let _lastFrameTime = 0;
function frameDelta(now) {
  const dt = _lastFrameTime ? (now - _lastFrameTime) / 1000 : 0;
  _lastFrameTime = now;
  return clamp(dt, 0, 0.1);
}
const savedPlayback = loadJSON(STORAGE_KEYS.playback);
const anim = {
  mixer: null,
  clips: [],
  action: null,
  index: 0,
  playing: false,
  speed: Number(savedPlayback.speed) > 0 ? Number(savedPlayback.speed) : 1,
  loop: LOOP_MODES[savedPlayback.loop] ? savedPlayback.loop : 'repeat',
};
const savePlayback = () => saveJSON(STORAGE_KEYS.playback, { speed: anim.speed, loop: anim.loop });
// Animation-like variant sets (see ANIM_SET_RE) drive the mixer, not a re-parse.
const animVariantSet = () => source.variants.find((v) => ANIM_SET_RE.test(v.name));
let _scrubWasPlaying = false;
let _lastTick = -1;

function setupAnimation(group) {
  const clips = (Array.isArray(group.animations) ? group.animations : []).filter((c) => c && c.duration > 0);
  if (!clips.length) {
    updateTransportUI();
    return;
  }
  // Skinned bounds come from the bind pose, so let skinned meshes skip frustum
  // culling — otherwise limbs can vanish at the viewport edge mid-animation.
  group.traverse((o) => {
    if (o.isSkinnedMesh) o.frustumCulled = false;
  });
  anim.mixer = new AnimationMixer(group);
  anim.mixer.timeScale = anim.speed;
  anim.mixer.addEventListener('finished', () => {
    // Fires only for the "once" loop mode (clamped at the last frame).
    anim.playing = false;
    updateTransportUI();
    invalidate();
  });
  anim.clips = clips;
  // Capture any remembered animation-variant choice BEFORE playClip(0), which
  // syncs the selection back to clip 0 and would otherwise clobber it.
  const set = animVariantSet();
  const remembered = set && anim.clips.length > 1 ? source.selections[set.name] : null;
  playClip(0);
  if (remembered) {
    const idx = resolveClipIndex(set, remembered);
    if (idx > 0) playClip(idx);
  }
}

function teardownAnimation() {
  if (anim.mixer) {
    anim.mixer.stopAllAction();
    if (currentInner) anim.mixer.uncacheRoot(currentInner);
  }
  anim.mixer = null;
  anim.clips = [];
  anim.action = null;
  anim.playing = false;
  updateTransportUI();
}

function playClip(i) {
  if (!anim.mixer || !anim.clips.length) return;
  anim.index = clamp(i, 0, anim.clips.length - 1);
  anim.mixer.stopAllAction();
  anim.action = anim.mixer.clipAction(anim.clips[anim.index]);
  anim.action.setLoop(LOOP_MODES[anim.loop], Infinity);
  anim.action.clampWhenFinished = true; // "once" holds the last frame, not the bind pose
  anim.action.reset().play();
  anim.playing = true;
  syncAnimVariantSelection();
  updateTransportUI();
  invalidate();
}

function setPlaying(on) {
  if (!anim.action) return;
  // If "once" already ran to the end, pressing play restarts it.
  if (on && anim.loop === 'once' && anim.action.time >= anim.clips[anim.index].duration - 1e-3) {
    anim.action.reset().play();
  }
  anim.playing = on;
  anim.action.paused = !on;
  updateTransportUI();
  invalidate();
}

// In ping-pong mode three keeps action.time rising on every pass and mirrors
// the pose (duration - time) on odd passes; map between the two views.
function onMirroredPass() {
  return anim.loop === 'pingpong' && (anim.action._loopCount & 1) === 1;
}

function seekTo(t) {
  if (!anim.action) return;
  const d = anim.clips[anim.index].duration;
  const shown = clamp(t, 0, d);
  anim.action.time = onMirroredPass() ? d - shown : shown;
  anim.mixer.update(0); // apply the pose at the new time even while paused
  updateTransportTime();
  invalidate();
}

function setSpeed(s) {
  anim.speed = s;
  if (anim.mixer) anim.mixer.timeScale = s;
  savePlayback();
}

function setLoopMode(mode) {
  anim.loop = LOOP_MODES[mode] ? mode : 'repeat';
  if (anim.action) anim.action.setLoop(LOOP_MODES[anim.loop], Infinity);
  savePlayback();
  updateTransportUI();
}

// Map a variant option onto a loaded clip index (exact name, then partial
// match, then positional).
function resolveClipIndex(set, option) {
  if (!set || option == null || !anim.clips.length) return -1;
  let idx = anim.clips.findIndex((c) => foldText(c.name) === foldText(option));
  if (idx < 0) idx = anim.clips.findIndex((c) => namesMatch(c.name, option));
  if (idx < 0 && set.options.length === anim.clips.length) idx = set.options.indexOf(option);
  return idx;
}

// Reflect the current clip back onto the animation-variant dropdown, so using
// the transport clip picker keeps the sidebar control in sync.
function syncAnimVariantSelection() {
  const set = animVariantSet();
  if (!set || !anim.clips.length) return;
  const clip = anim.clips[anim.index];
  const name = foldText(clip?.name);
  let opt = set.options.find((o) => foldText(o) === name) || set.options.find((o) => namesMatch(clip?.name, o)) || null;
  if (!opt && set.options.length === anim.clips.length) opt = set.options[anim.index];
  if (opt && source.selections[set.name] !== opt) {
    source.selections[set.name] = opt;
    ui[`var-${source.variants.indexOf(set)}`]?.refresh?.();
  }
}

// Called every frame from render(); advances the mixer while playing.
function tickAnimation(dt) {
  if (!anim.mixer || !anim.playing) return;
  anim.mixer.update(dt);
  invalidate(1);
  const k = Math.floor(anim.action.time * 10); // throttle DOM writes to ~10 Hz
  if (k !== _lastTick) {
    _lastTick = k;
    updateTransportTime();
  }
}

function updateTransportTime() {
  if (!anim.action) return;
  const d = anim.clips[anim.index].duration;
  const t = clamp(onMirroredPass() ? d - anim.action.time : anim.action.time, 0, d);
  const scrub = $('#anim-scrub');
  if (document.activeElement !== scrub) scrub.value = t; // don't fight the user's drag
  $('#anim-time').textContent = `${formatTime(t)} / ${formatTime(d)}`;
}

function updateTransportUI() {
  const has = anim.clips.length > 0;
  $('#anim-bar').hidden = !has;
  const arBtn = document.querySelector('#ar-controls [data-ar="anim"]');
  if (arBtn) {
    arBtn.hidden = !has;
    arBtn.textContent = anim.playing ? '⏸' : '▶';
  }
  refreshARPanel();
  if (!has) return;
  const play = $('#anim-play');
  play.textContent = anim.playing ? '⏸' : '▶';
  play.setAttribute('aria-label', anim.playing ? 'Pause' : 'Play');
  const sel = $('#anim-clip');
  sel.innerHTML = '';
  anim.clips.forEach((c, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = `${c.name || `Clip ${i + 1}`} (${formatTime(c.duration)})`;
    sel.append(o);
  });
  sel.value = String(anim.index);
  sel.hidden = anim.clips.length < 2;
  const scrub = $('#anim-scrub');
  scrub.max = anim.clips[anim.index].duration;
  scrub.step = Math.max(anim.clips[anim.index].duration / 500, 0.001);
  $('#anim-speed').value = String(anim.speed);
  $('#anim-loop').value = anim.loop;
  updateTransportTime();
}

function wireTransport() {
  $('#anim-play').addEventListener('click', () => setPlaying(!anim.playing));
  const scrub = $('#anim-scrub');
  scrub.addEventListener('pointerdown', () => {
    _scrubWasPlaying = anim.playing;
    if (anim.playing) setPlaying(false); // pause while scrubbing
  });
  scrub.addEventListener('input', () => seekTo(parseFloat(scrub.value)));
  // A click on the thumb fires no `change` (value unchanged), so resume on release too.
  const endScrub = () => {
    if (_scrubWasPlaying) setPlaying(true);
    _scrubWasPlaying = false;
  };
  scrub.addEventListener('change', endScrub);
  scrub.addEventListener('pointerup', endScrub);
  scrub.addEventListener('pointercancel', endScrub);
  $('#anim-clip').addEventListener('change', (e) => playClip(parseInt(e.target.value, 10)));
  $('#anim-speed').addEventListener('change', (e) => setSpeed(parseFloat(e.target.value)));
  $('#anim-loop').addEventListener('change', (e) => setLoopMode(e.target.value));
}

// ===========================================================================
// Deep links (the URL reflects the current model)
// ===========================================================================
function setUrlModel(name) {
  try {
    const url = new URL(location.href);
    if (name) url.searchParams.set('model', name);
    else url.searchParams.delete('model');
    history.replaceState(null, '', url);
  } catch {
    /* ignore */
  }
}

// ===========================================================================
// Model info panel
// ===========================================================================
function computeModelStats(group) {
  let meshes = 0;
  let skinned = 0;
  let tris = 0;
  let verts = 0;
  let lights = 0;
  const mats = new Set();
  const texs = new Set();
  group.traverse((o) => {
    if (o.isLight) lights++;
    if (!o.isMesh) return;
    meshes++;
    if (o.isSkinnedMesh) skinned++;
    const g = o.geometry;
    if (g) {
      const pos = g.getAttribute('position');
      const n = pos ? pos.count : 0;
      verts += n;
      tris += g.index ? g.index.count / 3 : n / 3;
    }
    for (const m of materialsOf(o)) {
      mats.add(m);
      for (const t of texturesOf(m)) texs.add(t);
    }
  });
  return { meshes, skinned, tris: Math.round(tris), verts, materials: mats.size, textures: texs.size, lights, clips: (group.animations || []).filter((c) => c && c.duration > 0).length };
}

function renderModelInfo(displayName, group, meta = {}) {
  const sec = $('#sec-info');
  sec.innerHTML = '';
  if (!group) {
    sec.append(el('div', 'muted', 'No model loaded.'));
    return;
  }
  const row = (k, v) => {
    const r = el('div', 'info-row');
    r.append(el('span', 'info-key', k), el('span', 'info-val', v));
    sec.append(r);
  };
  const s = computeModelStats(group);
  const m = (v) => v.toFixed(3);
  const cm = (v) => (v * 100).toFixed(1);
  row('Name', displayName);
  if (meta.extension) row('Format', String(meta.extension).toUpperCase());
  if (meta.size != null) row('File size', formatSize(meta.size));
  row('Size W × H × D', `${m(modelSize.x)} × ${m(modelSize.y)} × ${m(modelSize.z)} m`);
  row('', `${cm(modelSize.x)} × ${cm(modelSize.y)} × ${cm(modelSize.z)} cm`);
  row('Meshes', s.skinned ? `${s.meshes} (${s.skinned} skinned)` : String(s.meshes));
  row('Triangles', s.tris.toLocaleString());
  row('Vertices', s.verts.toLocaleString());
  row('Materials / textures', `${s.materials} / ${s.textures}`);
  if (s.lights) row('Embedded lights', String(s.lights));
  row('Animation clips', String(s.clips));
  if (source.variants.length) row('Variant sets', source.variants.map((v) => v.name).join(', '));
  sec.append(el('div', 'muted', 'Metres; the loader applies the file’s metersPerUnit and up-axis. Dimensions are the unscaled model.'));
}

// ===========================================================================
// Embedded USD lights UI
// ===========================================================================
function renderEmbeddedList() {
  const sec = $('#sec-embedded');
  const details = $('#details-embedded');
  const countPill = $('#embedded-count');
  sec.innerHTML = '';
  for (const k of Object.keys(ui)) if (k.startsWith('emb-')) delete ui[k]; // drop stale controls
  if (!embeddedLights.length) {
    details.hidden = true;
    return;
  }
  details.hidden = false;
  countPill.textContent = String(embeddedLights.length);
  sec.appendChild(el('div', 'muted', 'Lights defined inside the USD file (kept enabled by default). Independent of the viewer lights above.'));

  embeddedLights.forEach((entry, i) => {
    addGroupTitle(sec, `${entry.name} · ${entry.light.type}`);
    addToggle(sec, {
      id: `emb-en-${i}`,
      label: 'Enabled',
      get: () => entry.enabled,
      set: (v) => {
        entry.enabled = v;
        entry.light.visible = v;
        invalidate();
      },
    });
    const maxI = Math.max(entry.originalIntensity * 3, 1);
    addSlider(sec, {
      id: `emb-int-${i}`,
      label: 'Intensity',
      min: 0,
      max: Number(maxI.toFixed(2)),
      step: maxI / 200,
      get: () => entry.light.intensity,
      set: (v) => {
        entry.light.intensity = v;
        invalidate();
      },
    });
  });
}

// ===========================================================================
// Model list (modal)
// ===========================================================================
let models = [];
let activeModelName = null;

async function fetchModels({ autoload = false, request = requestModelList() } = {}) {
  const listEl = $('#model-list');
  listEl.innerHTML = '<div class="list-empty">Loading models…</div>';
  try {
    const res = await request;
    if (res.status === 401) return redirectToLogin();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    // Defensive: only well-formed, same-origin model entries are accepted.
    models = Array.isArray(data.models) ? data.models.filter(isValidModelEntry).map((m) => ({ ...m, folded: foldText(m.name) })) : [];
    renderModelList();
    $('#model-count').textContent = `${models.length} model${models.length === 1 ? '' : 's'}`;
    $('#data-note').textContent = data.warning ? `⚠ ${data.warning}` : '';
    if (!models.length) {
      if (!currentInner) showEmpty('No models found', 'Add USD/USDA/USDC/USDZ files to the ./data directory and press Refresh — or drop a file here.');
    } else if (autoload && !activeModelName && !currentInner) {
      // Honour a ?model= deep link (exact name first, then accent/case-insensitive).
      let wanted = null;
      if (linkedModel) {
        wanted = models.find((m) => m.name === linkedModel) || models.find((m) => m.folded === foldText(linkedModel)) || null;
      }
      selectModel(wanted || models[0], { keepTransform: true }); // restore the persisted transform on start-up
      if (linkedModel && !wanted) {
        showError(`The linked model "${linkedModel}" is not in ./data — opened the first model instead.`);
      }
    }
  } catch (err) {
    console.error('Failed to fetch models:', err);
    listEl.innerHTML = '';
    listEl.appendChild(el('div', 'list-empty', `Could not load model list (${err.message}).`));
    showError(`Could not reach the model API: ${err.message}`);
    if (!currentInner) showEmpty('Model list unavailable', 'Check that the server is running, then press Refresh.');
  }
}

// ---- Preview thumbnails ---------------------------------------------------
// Captured from the live canvas the first time a model is viewed (never by
// preloading the whole library) and kept in IndexedDB keyed by filename,
// versioned by the file's mtime so a re-exported model gets a fresh preview.
const THUMB_W = 320;
const THUMB_H = 240;
const thumbs = new Map(); // name -> { v, dataUrl, at }
const thumbWaiters = new Map(); // name -> resolve() (used by "Generate previews")
let thumbPending = null; // { name, version, framesLeft }

// Wake a "Generate previews" run waiting on this model (capture done or failed).
function resolveThumbWaiter(name) {
  const waiter = thumbWaiters.get(name);
  if (!waiter) return;
  thumbWaiters.delete(name);
  waiter();
}

async function thumbSave(name, entry) {
  thumbs.set(name, entry);
  await putThumb(name, entry);
  resolveThumbWaiter(name);
}

const hasFreshThumb = (m) => {
  const t = thumbs.get(m.name);
  return !!(t && t.dataUrl && t.v === m.modified);
};

function maybeRequestThumbnail(name, version) {
  const t = thumbs.get(name);
  if (t && t.dataUrl && t.v === version) return;
  thumbPending = { name, version, framesLeft: 2 }; // capture once the fitted view has been drawn
  invalidateView(3);
}

// Must run synchronously right after renderer.render() — the WebGL drawing
// buffer is only guaranteed intact until the current task ends.
function captureThumbnail() {
  const glCanvas = renderer.domElement;
  const c = document.createElement('canvas');
  c.width = THUMB_W;
  c.height = THUMB_H;
  const ctx = c.getContext('2d');
  const sw = glCanvas.width;
  const sh = glCanvas.height;
  const aspect = THUMB_W / THUMB_H;
  let cw = sw;
  let ch = sh;
  if (sw / sh > aspect) cw = Math.round(sh * aspect);
  else ch = Math.round(sw / aspect);
  ctx.drawImage(glCanvas, Math.round((sw - cw) / 2), Math.round((sh - ch) / 2), cw, ch, 0, 0, THUMB_W, THUMB_H); // centre crop
  return c.toDataURL('image/jpeg', 0.82);
}

// Called from the render loop right after a frame was drawn.
function afterFrameDrawn() {
  if (!thumbPending || renderer.xr.isPresenting) return;
  if (--thumbPending.framesLeft > 0) return;
  const { name, version } = thumbPending;
  thumbPending = null;
  try {
    const dataUrl = captureThumbnail();
    thumbSave(name, { v: version, dataUrl, at: Date.now() }).then(() => refreshCards(name));
  } catch (e) {
    console.warn('Preview capture failed:', e);
    resolveThumbWaiter(name);
  }
}

// ---- "Generate previews" (explicit, user-initiated, cancellable) ----------
const genState = { running: false, cancel: false };

function loadModelAndCapture(m) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      thumbWaiters.delete(m.name);
      resolve();
    }, 20000); // safety net (e.g. tab hidden → no frames)
    thumbWaiters.set(m.name, () => {
      clearTimeout(timer);
      resolve();
    });
    activeModelName = m.name;
    loadModel(m).then(() => {
      if (loadedModelName !== m.name) {
        // load failed — nothing will be captured
        thumbWaiters.delete(m.name);
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

async function generateAllPreviews() {
  if (genState.running) return;
  const status = $('#gen-status');
  const text = $('#gen-text');
  const bar = $('#gen-bar');
  const todo = models.filter((m) => !hasFreshThumb(m));
  if (!todo.length) {
    text.textContent = 'All previews are up to date.';
    bar.style.width = '100%';
    status.hidden = false;
    setTimeout(() => (status.hidden = true), 1800);
    return;
  }
  genState.running = true;
  genState.cancel = false;
  $('#gen-previews').disabled = true;
  status.hidden = false;
  const restore = loadedModelName;
  let done = 0;
  for (const m of todo) {
    if (genState.cancel) break; // also set when the user picks a model mid-run
    text.textContent = `Generating previews ${done + 1} / ${todo.length} — ${m.name}`;
    bar.style.width = `${Math.round((done / todo.length) * 100)}%`;
    const previous = activeModelName;
    await loadModelAndCapture(m);
    done++;
    refreshCards(previous, m.name);
  }
  bar.style.width = '100%';
  text.textContent = genState.cancel ? `Stopped after ${done} of ${todo.length}.` : `Done — ${done} preview${done === 1 ? '' : 's'} generated.`;
  setTimeout(() => (status.hidden = true), 2200);
  genState.running = false;
  $('#gen-previews').disabled = false;
  // Put the model the user was looking at back on stage (gallery stays open),
  // unless they picked another one meanwhile (which cancelled the run).
  const back = genState.cancel ? null : models.find((m) => m.name === restore);
  if (back && loadedModelName !== back.name) {
    activeModelName = back.name;
    loadModel(back);
    renderModelList();
  }
}

// ---- Gallery rendering -----------------------------------------------------
const byName = (a, b) => compareNames(a.name, b.name);
const SORTERS = {
  name: byName,
  size: (a, b) => a.size - b.size || byName(a, b),
  modified: (a, b) => (a.modified > b.modified) - (a.modified < b.modified) || byName(a, b), // ISO dates sort as text
  extension: (a, b) => a.extension.localeCompare(b.extension) || byName(a, b),
};

function visibleModels() {
  const q = foldText($('#model-search')?.value || '').trim();
  const dir = gallery.dir === 'desc' ? -1 : 1;
  const sorter = SORTERS[gallery.sort] || byName;
  return models.filter((m) => (gallery.format === 'all' || m.extension === gallery.format) && (!q || m.folded.includes(q))).sort((a, b) => sorter(a, b) * dir);
}

function syncGalleryToolbar() {
  document.querySelectorAll('.gallery-toolbar [data-view]').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === gallery.view);
    b.setAttribute('aria-pressed', b.dataset.view === gallery.view ? 'true' : 'false');
  });
  document.querySelectorAll('.gallery-toolbar [data-sort]').forEach((b) => {
    const on = b.dataset.sort === gallery.sort;
    b.classList.toggle('active', on);
    b.textContent = on ? `${b.dataset.label} ${gallery.dir === 'asc' ? '▲' : '▼'}` : b.dataset.label;
  });
  const counts = {};
  for (const m of models) counts[m.extension] = (counts[m.extension] || 0) + 1;
  if (gallery.format !== 'all' && !counts[gallery.format]) gallery.format = 'all';
  const chips = $('#format-chips');
  chips.innerHTML = '';
  const chip = (key, label, n) => {
    const b = el('button', `seg-btn${gallery.format === key ? ' active' : ''}`, `${label} ${n}`);
    b.type = 'button';
    b.dataset.format = key;
    chips.append(b);
  };
  chip('all', 'All', models.length);
  for (const ext of MODEL_EXTENSIONS) if (counts[ext]) chip(ext, ext.toUpperCase(), counts[ext]);
}

function updateGallerySummary(shown) {
  const total = models.reduce((s, m) => s + m.size, 0);
  const withPreview = models.filter(hasFreshThumb).length;
  const parts = [];
  if (models.length) parts.push(shown === models.length ? `${models.length} models` : `${shown} of ${models.length} shown`);
  if (models.length) parts.push(formatSize(total));
  if (models.length) parts.push(`${withPreview}/${models.length} previews`);
  $('#gallery-summary').textContent = parts.join(' · ');
}

function buildCard(m) {
  const card = el('button', 'model-card');
  card.type = 'button';
  card.setAttribute('role', 'option');
  card.dataset.name = m.name;
  card.title = `${m.name}\n${formatSize(m.size)} · ${new Date(m.modified).toLocaleString()}`;
  const isActive = m.name === activeModelName;
  if (isActive) {
    card.classList.add('active');
    card.setAttribute('aria-selected', 'true');
  }

  const thumb = el('div', 'card-thumb');
  const t = thumbs.get(m.name);
  if (t && t.dataUrl) {
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = t.dataUrl;
    thumb.append(img);
  } else {
    const ph = el('div', 'ph', m.extension.toUpperCase());
    ph.append(el('small', null, 'no preview yet'));
    thumb.append(ph);
  }
  if (isActive) thumb.append(el('span', 'card-badge', 'Viewing'));

  const body = el('div', 'card-body');
  body.append(el('div', 'card-name', m.name));
  const meta = el('div', 'card-meta');
  meta.append(el('span', 'ext', m.extension), el('span', null, formatSize(m.size)), el('span', null, relTime(m.modified)));
  body.append(meta);

  card.append(thumb, body);
  card.addEventListener('click', () => selectModel(m));
  return card;
}

// Rebuilds the whole gallery. Skipped while the dialog is closed: openModels()
// renders it afresh.
function renderModelList() {
  if ($('#models-modal').hidden) return;
  const listEl = $('#model-list');
  listEl.className = `model-list ${gallery.view === 'list' ? 'gallery-list' : 'gallery-grid'}`;
  listEl.innerHTML = '';
  syncGalleryToolbar();
  if (!models.length) {
    listEl.appendChild(el('div', 'list-empty', 'No models in ./data'));
    updateGallerySummary(0);
    return;
  }
  const visible = visibleModels();
  if (!visible.length) {
    listEl.appendChild(el('div', 'list-empty', 'No models match the current search / filter.'));
    updateGallerySummary(0);
    return;
  }
  listEl.append(...visible.map(buildCard));
  updateGallerySummary(visible.length);
}

// Redraw single cards (new preview, "Viewing" badge) without touching the rest.
function refreshCards(...names) {
  if ($('#models-modal').hidden) return;
  const cards = [...document.querySelectorAll('#model-list .model-card')];
  for (const card of cards) {
    const m = names.includes(card.dataset.name) && models.find((x) => x.name === card.dataset.name);
    if (m) card.replaceWith(buildCard(m));
  }
  updateGallerySummary(cards.length);
}

function wireGallery() {
  document.querySelectorAll('.gallery-toolbar [data-view]').forEach((b) =>
    b.addEventListener('click', () => {
      gallery.view = b.dataset.view;
      saveGallery();
      renderModelList();
    })
  );
  document.querySelectorAll('.gallery-toolbar [data-sort]').forEach((b) =>
    b.addEventListener('click', () => {
      if (gallery.sort === b.dataset.sort) gallery.dir = gallery.dir === 'asc' ? 'desc' : 'asc';
      else {
        gallery.sort = b.dataset.sort;
        gallery.dir = b.dataset.sort === 'size' || b.dataset.sort === 'modified' ? 'desc' : 'asc';
      }
      saveGallery();
      renderModelList();
    })
  );
  $('#format-chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-format]');
    if (!b) return;
    gallery.format = b.dataset.format;
    saveGallery();
    renderModelList();
  });
  $('#gen-previews').addEventListener('click', generateAllPreviews);
  $('#gen-cancel').addEventListener('click', () => {
    genState.cancel = true;
  });
  // Arrow keys move between cards (Enter/Space activate the focused card natively).
  $('#model-list').addEventListener('keydown', (e) => {
    const listEl = $('#model-list');
    const cards = [...listEl.querySelectorAll('.model-card')];
    const i = cards.indexOf(document.activeElement);
    if (i < 0 || !cards.length) return;
    const cols = gallery.view === 'list' ? 1 : Math.max(1, Math.round(listEl.clientWidth / (cards[0].offsetWidth + 10)));
    const delta = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols }[e.key];
    if (delta === undefined) return;
    e.preventDefault();
    const j = clamp(i + delta, 0, cards.length - 1);
    cards[j].focus();
    cards[j].scrollIntoView({ block: 'nearest' });
  });
}

function selectModel(model, { keepTransform = false } = {}) {
  if (genState.running) genState.cancel = true; // the user's pick wins over "Generate previews"
  activeModelName = model.name;
  setUrlModel(model.name);
  // Reset model-specific transform; keep global lighting/environment settings.
  if (!keepTransform) resetModelTransform({ unplaceAR: true });
  refreshAllControls();
  closeModels();
  loadModel(model);
}

// ===========================================================================
// Loading / error / empty UI
// ===========================================================================
function setLoading(on, text) {
  const l = $('#loading');
  if (text) $('#loading-text').textContent = text;
  l.hidden = !on;
}
function showError(msg) {
  $('#error-text').textContent = msg;
  $('#error-banner').hidden = false;
}
function clearError() {
  $('#error-banner').hidden = true;
}
function showEmpty(title, sub) {
  const e = $('#empty-state');
  e.querySelector('.overlay-text').textContent = title || 'No model selected';
  e.querySelector('.muted').textContent = sub || 'Open Models to pick one, or drop a USD file here.';
  e.hidden = false;
}
function hideEmpty() {
  $('#empty-state').hidden = true;
}
function setCurrentModelName(name) {
  $('#current-model').textContent = name;
}

// ===========================================================================
// WebXR AR
// ===========================================================================
const ar = {
  active: false,
  hitTestSource: null, // from the middle of the view: phones, and headsets without a tracked pointer
  reticleVisible: false,
  reticleOwner: null, // pointer the reticle belongs to (null: the view)
  aim: null, // pointer used last; its ray moves the reticle
  twoHands: null, // running two-handed gesture: { a, b, scaleMul, yaw } at its start
  page: 'model', // what the panel shows: 'model' or 'light'
  panel: null, // in-scene status and buttons, for browsers without DOM overlay
  follower: new PanelFollower(),
  placed: false,
  yaw: 0,
  scaleMul: 1,
  lightProbe: null,
  placePos: new Vector3(),
  placeQuat: new Quaternion(),
  prevA: false,
  prevB: false,
  stickMoved: false,
  hudAt: 0,
  savedCamera: null, // desktop camera + orbit target, restored when AR ends
  refit: false, // the model changed during AR: frame it instead
};
const AR_GROUND_SIZE = 5; // × model size
const _yawQuat = new Quaternion();
const _yAxis = new Vector3(0, 1, 0);
const _p = new Vector3();
const _q = new Quaternion();
const _s = new Vector3();
const _normal = new Vector3();

function setupARButton() {
  const holder = $('#ar-button-holder');
  const arOverlay = $('#ar-overlay');
  const sessionInit = {
    requiredFeatures: ['hit-test'],
    // Without 'hand-tracking' a browser may leave out hands as pointers altogether.
    optionalFeatures: ['dom-overlay', 'light-estimation', 'local-floor', 'hand-tracking'],
    domOverlay: { root: arOverlay },
  };
  // Hand visibility over to ARButton, which toggles the inline display.
  arOverlay.style.display = 'none';
  arOverlay.hidden = false;
  const btn = ARButton.createButton(renderer, sessionInit);
  holder.appendChild(btn);

  arPointers.forEach(wirePointer);
  renderer.xr.addEventListener('sessionstart', onXRStart);
  renderer.xr.addEventListener('sessionend', onXREnd);

  const controlsEl = $('#ar-controls');
  // Tapping an overlay button must not also count as an XR "select" (which
  // would re-place the model at the reticle every time you press "+").
  controlsEl.addEventListener('beforexrselect', (e) => e.preventDefault());
  controlsEl.querySelectorAll('[data-ar]').forEach((b) => {
    b.addEventListener('click', () => handleARAction(b.dataset.ar));
  });
}

function onXRStart() {
  const session = renderer.xr.getSession();
  ar.active = true;
  ar.placed = false;
  ar.hitTestSource = null;
  ar.lightProbe = null;
  ar.reticleVisible = false;
  controls.enabled = false;
  // three overwrites the camera with the headset pose; keep the desktop view.
  ar.savedCamera = { position: camera.position.clone(), quaternion: camera.quaternion.clone(), target: controls.target.clone(), near: camera.near, far: camera.far };
  applyARClip();

  renderer.xr.setFoveation(1); // cheaper shading towards the edge of the view
  scene.background = null; // passthrough
  groundMesh.visible = false;
  modelContainer.visible = false; // hidden until placed
  invalidateShadows();
  if (!session.domOverlayState) {
    if (!ar.panel) {
      ar.panel = new ARPanel();
      scene.add(ar.panel.object);
    }
    ar.follower.reset();
    ar.panel.object.visible = true;
    ar.page = 'model';
    refreshARPanel();
  }

  session
    .requestReferenceSpace('viewer')
    .then((viewerSpace) => session.requestHitTestSource?.({ space: viewerSpace }))
    .then((src) => {
      if (src) ar.hitTestSource = src;
    })
    .catch((e) => {
      console.warn('hit-test unavailable:', e);
      updateARStatus('Surface detection (hit-test) is unavailable on this device');
    });

  // Optional light estimation — never required.
  try {
    const enabled = session.enabledFeatures;
    if (session.requestLightProbe && (!enabled || enabled.includes('light-estimation'))) {
      session
        .requestLightProbe()
        .then((p) => {
          ar.lightProbe = p;
        })
        .catch(() => {});
    }
  } catch {
    /* ignore */
  }

  session.addEventListener('select', onARSelect);
  applyARLighting();
  showARPrompt();
}

function onXREnd() {
  ar.active = false;
  controls.enabled = true;
  modelContainer.visible = true;
  ar.placed = false;
  cancelHitTest(ar.hitTestSource);
  ar.hitTestSource = null;
  ar.lightProbe = null;
  reticle.visible = false;
  if (ar.panel) ar.panel.object.visible = false;
  applyEnvironment(); // restore background from settings
  applyGround();
  applyTransform(); // restore desktop transform
  applyLighting(); // restore desktop light intensities
  if (ar.savedCamera) {
    camera.position.copy(ar.savedCamera.position);
    camera.quaternion.copy(ar.savedCamera.quaternion);
    controls.target.copy(ar.savedCamera.target);
    camera.near = ar.savedCamera.near;
    camera.far = ar.savedCamera.far;
    camera.updateProjectionMatrix();
    ar.savedCamera = null;
    controls.update();
  }
  if (ar.refit) {
    ar.refit = false;
    fitCameraToObject(modelContainer);
  }
  invalidate();
}

function applyARClip() {
  Object.assign(camera, arClipPlanes(modelRadius * modelContainer.scale.x));
}

// The browser drops hit-test sources with the session; cancelling one twice throws.
function cancelHitTest(source) {
  try {
    source?.cancel();
  } catch {
    /* already gone */
  }
}

function placeModel(position, quaternion) {
  if (!currentInner) return;
  ar.placePos.copy(position);
  ar.placeQuat.copy(quaternion);
  ar.placed = true;
  modelContainer.visible = true;
  applyARPlacement();
  applyGround(); // shows the shadow on the real surface
  showARPrompt();
}

function placeAtReticle() {
  if (!ar.reticleVisible) return;
  reticle.matrix.decompose(_p, _q, _s);
  placeModel(_p, _q);
}

// A tap on a phone's screen (or a gaze click) places the model at the reticle.
// Controllers and hands have a ray of their own: see "AR pointers".
function onARSelect(e) {
  if (e.inputSource.targetRayMode !== 'tracked-pointer') placeAtReticle();
}

function applyARPlacement() {
  modelContainer.position.copy(ar.placePos);
  _yawQuat.setFromAxisAngle(_yAxis, ar.yaw);
  modelContainer.quaternion.copy(ar.placeQuat).multiply(_yawQuat);
  const s = settings.transform.scale * ar.scaleMul;
  modelContainer.scale.setScalar(s);
  updateModelDependents();
}

function handleARAction(action) {
  if (handleLightAction(action)) return;
  switch (action) {
    case 'scale-up':
      ar.scaleMul *= 1.25;
      break;
    case 'scale-down':
      ar.scaleMul /= 1.25;
      break;
    case 'rotate':
      ar.yaw += Math.PI / 8;
      break;
    case 'reset':
      ar.scaleMul = 1;
      ar.yaw = 0;
      if (ar.reticleVisible) reticle.matrix.decompose(ar.placePos, ar.placeQuat, _s); // snap back to the surface you're looking at
      break;
    case 'anim':
      setPlaying(!anim.playing);
      return;
    case 'exit':
      renderer.xr.getSession()?.end();
      return;
  }
  ar.scaleMul = clamp(ar.scaleMul, AR_SCALE_MIN, AR_SCALE_MAX);
  if (ar.placed) applyARPlacement();
  else updateARStatus('Place the model on a surface first');
}

// ---- Panel pages -------------------------------------------------------------
function refreshARPanel() {
  ar.panel?.setRows(ar.page === 'light' ? lightRows() : modelRows());
}

const modelRows = () => [
  [
    { id: 'scale-down', label: 'Smaller' },
    { id: 'scale-up', label: 'Larger' },
    { id: 'rotate', label: 'Turn' },
    ...(anim.clips.length ? [{ id: 'anim', label: anim.playing ? 'Pause' : 'Play' }] : []),
    { id: 'reset', label: 'Reset' },
    { id: 'light', label: 'Light' },
    { id: 'exit', label: 'Exit AR', danger: true },
  ],
];

// The light page edits the same settings as the sidebar, so a change made in the
// headset is saved and still there on the desktop.
const INTENSITY_RANGES = { ambient: { max: 4, step: 0.05 }, key: { max: 10, step: 0.05 }, fill: { max: 6, step: 0.05 }, point: { max: 100, step: 1 } };
const shadowShown = () => settings.shadow.enabled && settings.key.enabled && settings.ground.enabled && settings.ground.receive;

function lightRows() {
  const percent = (value, normal) => `${Math.round((value / normal) * 100)}%`;
  const main = settings.key.enabled ? 'key' : 'ambient';
  return [
    ['default', ...Object.keys(LIGHTING_PRESETS)].map((key) => ({
      id: `preset:${key}`,
      label: key.charAt(0).toUpperCase() + key.slice(1),
      active: settings.preset === key,
    })),
    [
      { label: `Light ${percent(settings[main].intensity, DEFAULT_SETTINGS[main].intensity)}`, weight: 2 },
      { id: 'light-down', label: '−' },
      { id: 'light-up', label: '+' },
      { label: `Surroundings ${percent(settings.env.envIntensity, DEFAULT_SETTINGS.env.envIntensity)}`, weight: 2.8 },
      { id: 'env-down', label: '−' },
      { id: 'env-up', label: '+' },
    ],
    [
      { id: 'light-turn', label: 'Turn light' },
      { id: 'shadow', label: `Shadow: ${shadowShown() ? 'on' : 'off'}`, active: shadowShown() },
      { id: 'back', label: 'Back' },
    ],
  ];
}

/** Handles the light page's buttons; false for any other action. */
function handleLightAction(action) {
  const edit = (change, apply) => {
    change();
    asCustom(apply)();
    refreshAllControls(); // sidebar and panel
    saveSettings();
  };
  if (action.startsWith('preset:')) {
    applyLightingPreset(action.slice(7));
    return true;
  }
  switch (action) {
    case 'light':
      ar.page = 'light';
      refreshARPanel();
      updateARStatus('Light and surroundings');
      return true;
    case 'back':
      ar.page = 'model';
      refreshARPanel();
      showARPrompt();
      return true;
    case 'light-down':
    case 'light-up':
      edit(() => {
        for (const [name, range] of Object.entries(INTENSITY_RANGES)) settings[name].intensity = stepIntensity(settings[name].intensity, action === 'light-up', range);
      }, applyLighting);
      return true;
    case 'env-down':
    case 'env-up':
      edit(() => {
        settings.env.envIntensity = stepIntensity(settings.env.envIntensity, action === 'env-up', { max: 3, step: 0.05 });
      }, applyEnvironment);
      return true;
    case 'light-turn': // an eighth of a turn, to match the shadow to the room's
      edit(() => {
        for (const light of [settings.key, settings.fill]) {
          const { x, z } = light;
          light.x = Number(((x + z) * Math.SQRT1_2).toFixed(2));
          light.z = Number(((z - x) * Math.SQRT1_2).toFixed(2));
        }
      }, applyLighting);
      return true;
    case 'shadow':
      edit(
        () => {
          const on = !shadowShown();
          settings.shadow.enabled = on;
          if (on) settings.key.enabled = settings.ground.enabled = settings.ground.receive = true;
        },
        () => {
          applyLighting();
          applyGround();
          applyShadows();
        }
      );
      return true;
    default:
      return false;
  }
}

function applyARLighting() {
  const m = AR_LIGHTING[settings.ar.lighting] || AR_LIGHTING.neutral;
  hemi.visible = settings.ambient.enabled;
  hemi.intensity = settings.ambient.intensity * m.ambient;
  keyLight.visible = settings.key.enabled;
  keyLight.intensity = settings.key.intensity * m.key;
}

function applyLightEstimate(estimate) {
  const p = estimate.primaryLightIntensity;
  if (!p) return;
  const lum = 0.2126 * p.x + 0.7152 * p.y + 0.0722 * p.z;
  // Best-effort mapping; clamped to a sane range.
  keyLight.intensity = clamp(lum, 0.2, 4);
}

function updateARStatus(text) {
  $('#ar-status').textContent = text;
  ar.panel?.set({ status: text });
}

const isHand = (source) => !!source.hand || !!source.profiles?.some((p) => p.includes('hand'));

// What to do next, in the words of the input at hand.
function showARPrompt() {
  const tracked = arPointers.filter((p) => p.source);
  let place = 'Aim the ring at a surface and tap to place the model';
  let help = ['Use the buttons to scale and rotate'];
  if (tracked.some((p) => !isHand(p.source))) {
    place = 'Point at a surface and pull the trigger to place the model';
    help = ['Hold trigger on the model: move · both triggers: scale, turn', 'Thumbstick ↕ scale ↔ turn · A/X reset · B/Y exit'];
  } else if (tracked.length) {
    place = 'Point at a surface and pinch to place the model';
    help = ['Pinch the model and hold: move', 'Pinch with both hands: scale, turn'];
  }
  $('#ar-help').textContent = help.join(' · ');
  ar.panel?.set({ help: help.join('\n') });
  updateARStatus(!currentInner ? 'No model loaded — exit AR and pick a model first' : ar.placed ? 'Placed' : place);
}

// ---- AR pointers ------------------------------------------------------------
// One entry per controller or hand. three poses `controller` (the pointing ray)
// and `grip` (where it is held) and forwards the select events: the trigger, or
// a pinch. What a press does depends on what the ray was on when it began:
//   panel button      press it
//   model             drag the model along its surface
//   anything else     place the model at the reticle, on release
// While both are pressed outside the panel, the model scales and turns instead.
const beamGeometry = new BoxGeometry(0.004, 0.004, 1).translate(0, 0, -0.5);
const beamMaterial = new MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.55, toneMapped: false });
const arPointers = [0, 1].map((i) => ({
  controller: renderer.xr.getController(i),
  grip: renderer.xr.getControllerGrip(i),
  beam: new Mesh(beamGeometry, beamMaterial),
  source: null, // XRInputSource while connected
  hitTest: null,
  ray: new Ray(),
  over: null, // { panel: true, distance, button } or { panel: false, distance } on the model
  press: null, // { button, onPanel, drag, spot, used } while pressed
}));

function wirePointer(p) {
  p.controller.add(p.beam);
  scene.add(p.controller); // invisible until it is tracked in a session
  p.controller.addEventListener('connected', (e) => connectPointer(p, e.data));
  p.controller.addEventListener('disconnected', () => disconnectPointer(p));
  p.controller.addEventListener('selectstart', () => pressPointer(p));
  p.controller.addEventListener('select', () => clickPointer(p));
  p.controller.addEventListener('selectend', () => releasePointer(p));
}

// May run before "sessionstart": three announces inputs as soon as they appear.
function connectPointer(p, source) {
  p.beam.visible = source.targetRayMode === 'tracked-pointer';
  if (!p.beam.visible) return;
  p.source = source;
  renderer.xr
    .getSession()
    .requestHitTestSource?.({ space: source.targetRaySpace })
    .then((hitTest) => {
      if (p.source === source) p.hitTest = hitTest;
      else cancelHitTest(hitTest);
    })
    .catch((e) => console.warn('hit-test along the controller ray unavailable:', e));
  if (ar.active) showARPrompt();
}

function disconnectPointer(p) {
  releasePointer(p);
  cancelHitTest(p.hitTest);
  p.source = p.hitTest = p.over = null;
  if (ar.aim === p) ar.aim = null;
  if (ar.active) showARPrompt();
}

function updatePointer(p) {
  p.over = null;
  if (!p.source || !p.controller.visible) return;
  p.ray.origin.setFromMatrixPosition(p.controller.matrix);
  p.ray.direction.set(0, 0, -1).transformDirection(p.controller.matrix);
  const onPanel = ar.panel?.pick(p.ray);
  if (onPanel) {
    p.over = { panel: true, ...onPanel };
  } else if (ar.placed) {
    const distance = rayToModel(p.ray, modelContainer.matrixWorld, modelSize);
    if (distance !== null) p.over = { panel: false, distance };
  }
}

function pressPointer(p) {
  if (!ar.active || !p.source) return;
  updatePointer(p);
  // A pinch jerks the ray, so the model goes where it pointed when the pinch began.
  const aimed = ar.reticleVisible && ar.reticleOwner === p;
  p.press = { onPanel: !!p.over?.panel, button: p.over?.button ?? null, drag: null, spot: aimed ? reticle.matrix.clone() : null, used: false };
  ar.aim = p;
  if (p.over && !p.over.panel) startDrag(p);
  if (ar.placed && arPointers.every((q) => q.press && !q.press.onPanel)) startTwoHands();
}

function clickPointer(p) {
  const { press } = p;
  if (!press || press.used || press.drag) return;
  if (press.onPanel) {
    if (press.button) handleARAction(press.button);
  } else if (press.spot) {
    press.spot.decompose(_p, _q, _s);
    placeModel(_p, _q);
  } else if (!ar.reticleOwner || ar.reticleOwner === p) {
    placeAtReticle();
  }
}

function releasePointer(p) {
  p.press = null;
  if (ar.twoHands) showScale({ final: true });
  ar.twoHands = null;
}

// Dragging slides the model over its surface under the ray. A ray that passes
// above the horizon has no point there; the model then hangs on it at the
// distance it was grabbed.
function startDrag(p) {
  const onSurface = !!rayToSurface(p.ray, ar.placePos, surfaceNormal(ar.placeQuat, _normal), _p);
  const reach = p.over.distance;
  if (!onSurface) p.ray.at(reach, _p);
  p.press.drag = { onSurface, reach, offset: ar.placePos.clone().sub(_p) };
}

function dragModel(p) {
  const { onSurface, reach, offset } = p.press.drag;
  surfaceNormal(ar.placeQuat, _normal);
  if (!onSurface) p.ray.at(reach, _p);
  else if (!rayToSurface(p.ray, ar.placePos, _normal, _p)) return;
  ar.placePos.add(_p.add(offset).sub(ar.placePos).projectOnPlane(_normal));
  applyARPlacement();
}

const handPosition = (p) => (p.source.gripSpace ? p.grip : p.controller).position;

function startTwoHands() {
  for (const { press } of arPointers) {
    press.used = true;
    press.drag = null;
  }
  const [a, b] = arPointers.map((p) => handPosition(p).clone());
  ar.twoHands = { a, b, scaleMul: ar.scaleMul, yaw: ar.yaw };
}

function updateTwoHands() {
  if (!arPointers.every((p) => p.source && p.controller.visible)) return; // tracking lost for a moment
  const { a, b, scaleMul, yaw } = ar.twoHands;
  const change = twoHandChange(a, b, ...arPointers.map(handPosition), surfaceNormal(ar.placeQuat, _normal));
  ar.scaleMul = clamp(scaleMul * change.scale, AR_SCALE_MIN, AR_SCALE_MAX);
  ar.yaw = yaw + change.yaw;
  applyARPlacement();
  showScale();
}

function updateReticle(frame, refSpace) {
  const live = arPointers.filter((p) => p.hitTest && p.controller.visible);
  const p = live.find((q) => q === ar.aim) ?? live.find((q) => q.source.handedness === 'right') ?? live[0] ?? null;
  const source = p ? p.hitTest : ar.hitTestSource;
  const busy = !!ar.twoHands || !!p?.over || !!p?.press?.drag;
  const pose = source && !busy ? frame.getHitTestResults(source)[0]?.getPose(refSpace) : null;
  ar.reticleOwner = p;
  ar.reticleVisible = reticle.visible = !!pose;
  if (pose) reticle.matrix.fromArray(pose.transform.matrix);
}

const BEAM_LENGTH = 1.5; // when the ray ends nowhere
function updateBeam(p) {
  let length = p.over?.distance ?? BEAM_LENGTH;
  if (ar.reticleVisible && ar.reticleOwner === p) length = _p.setFromMatrixPosition(reticle.matrix).distanceTo(p.ray.origin);
  p.beam.scale.z = Math.max(length, 0.01);
}

function updatePanel(frame, refSpace, dt) {
  const head = frame.getViewerPose(refSpace)?.transform;
  if (!head) return;
  _p.copy(head.position);
  _q.copy(head.orientation);
  const onPanel = arPointers.find((p) => p.over?.panel);
  ar.panel.set({ hover: onPanel?.over.button ?? null });
  ar.panel.update(ar.follower.update(_p, _q, dt, !!onPanel), _p);
}

// Deadzone + rates for controller-driven manipulation.
const AR_DEADZONE = 0.15;
const AR_SCALE_PER_SEC = 1.8; // full stick ≈ x6 per second
const AR_SCALE_MIN = 0.02; // limits for ar.scaleMul, shared by stick and buttons
const AR_SCALE_MAX = 100;
const AR_ROT_PER_SEC = 2.2; // radians/sec at full stick

// Transient HUD text, throttled so it doesn't thrash the dom-overlay.
function arHud(text) {
  const now = performance.now();
  if (now - ar.hudAt > 120) {
    ar.hudAt = now;
    updateARStatus(text);
  }
}

// `final` gets past the throttle, so the last value shown is the real one.
function showScale({ final = false } = {}) {
  if (final) ar.hudAt = 0;
  arHud(`Scale ${Math.round(settings.transform.scale * ar.scaleMul * 100)}%`);
}

// Reliable manipulation on Quest: the WebXR controller Gamepad (thumbstick +
// face buttons). This works even where the dom-overlay's own button taps do
// not. Either hand's thumbstick scales (up/down) and rotates (left/right);
// A/X resets; B/Y exits. Placement stays on the trigger (the "select" event).
function pollARControllers(dt) {
  const session = renderer.xr.getSession();
  if (!session || !dt) return;
  try {
    let ax = 0;
    let ay = 0;
    let aPressed = false;
    let bPressed = false;
    for (const src of session.inputSources) {
      const gp = src.gamepad;
      if (!gp || isHand(src)) continue; // a hand's buttons are gestures, not A/B/X/Y
      const axes = gp.axes || [];
      const x = axes.length >= 4 ? axes[2] : axes[0] || 0; // xr-standard thumbstick
      const y = axes.length >= 4 ? axes[3] : axes[1] || 0;
      if (Math.abs(x) > Math.abs(ax)) ax = x;
      if (Math.abs(y) > Math.abs(ay)) ay = y;
      const b = gp.buttons || [];
      if (b[4] && b[4].pressed) aPressed = true; // A / X
      if (b[5] && b[5].pressed) bPressed = true; // B / Y
    }
    if (Math.abs(ax) < AR_DEADZONE) ax = 0;
    if (Math.abs(ay) < AR_DEADZONE) ay = 0;

    // Face buttons: rising-edge so a held press fires once.
    if (aPressed && !ar.prevA) handleARAction('reset');
    if (bPressed && !ar.prevB) handleARAction('exit');
    ar.prevA = aPressed;
    ar.prevB = bPressed;

    if (!ar.placed) {
      if ((ax || ay) && currentInner) arHud('Place the model on a surface first');
      return;
    }
    let changed = false;
    if (ay) {
      ar.scaleMul = clamp(ar.scaleMul * Math.exp(-ay * AR_SCALE_PER_SEC * dt), AR_SCALE_MIN, AR_SCALE_MAX);
      changed = true;
    }
    if (ax) {
      ar.yaw += ax * AR_ROT_PER_SEC * dt;
      changed = true;
    }
    if (changed) applyARPlacement();
    if (changed || ar.stickMoved) showScale({ final: !changed });
    ar.stickMoved = changed;
  } catch {
    /* never let a controller quirk break the render loop */
  }
}

function updateAR(frame, dt) {
  const refSpace = renderer.xr.getReferenceSpace();
  if (refSpace) {
    if (ar.panel?.object.visible) updatePanel(frame, refSpace, dt);
    arPointers.forEach(updatePointer);
    if (ar.twoHands) updateTwoHands();
    else for (const p of arPointers) if (p.press?.drag && p.controller.visible) dragModel(p);
    updateReticle(frame, refSpace);
    arPointers.forEach(updateBeam);
  }
  if (ar.lightProbe && settings.ar.lighting === 'auto' && frame.getLightEstimate) {
    try {
      const est = frame.getLightEstimate(ar.lightProbe);
      if (est) applyLightEstimate(est);
    } catch {
      /* ignore */
    }
  }
  pollARControllers(dt);
}

// ===========================================================================
// Render loop & resize
// ===========================================================================
// Match the drawing buffer to the canvas's *displayed* size. CSS sizes the
// canvas to 100% of its holder, so canvas.clientWidth/Height is the source of
// truth. Running this every frame corrects any resize the browser didn't fire
// an event for (e.g. the pane resized while hidden) — no stale size, no clip.
function resizeToDisplay() {
  const canvas = renderer.domElement;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (w === 0 || h === 0) return false;
  const pr = renderer.getPixelRatio();
  if (canvas.width !== Math.floor(w * pr) || canvas.height !== Math.floor(h * pr)) {
    renderer.setSize(w, h, false); // false = leave the canvas style to CSS
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    return true;
  }
  return false;
}

// Render on demand. The animation loop keeps ticking (WebXR requires it), but
// the scene is only drawn when something changed — camera motion, a setting,
// a model swap, a resize. Idle frames cost nothing, which matters for battery
// on Quest and phones. In an XR session every frame is drawn.
function render(time, frame) {
  const dt = frameDelta(time);
  tickAnimation(dt);
  if (renderer.xr.isPresenting) {
    if (frame) updateAR(frame, dt);
    renderer.render(scene, camera);
    return;
  }
  if (resizeToDisplay()) invalidateView();
  if (controls.update()) invalidateView(2); // true while dragging or while damping is still settling
  if (framesToRender <= 0) return;
  framesToRender--;
  renderer.render(scene, camera);
  afterFrameDrawn();
}
renderer.setAnimationLoop(render);

// GPU resets (common on standalone headsets): three restores the context, but
// with render-on-demand nothing would redraw until something changed.
renderer.domElement.addEventListener('webglcontextlost', () => {
  showError('Graphics context lost — waiting for the GPU to recover…');
});
renderer.domElement.addEventListener('webglcontextrestored', () => {
  clearError();
  // Render-target textures (the generated environment map) do not survive a
  // context loss and three cannot re-upload them, so rebuild the IBL; every
  // other resource (geometry, image textures, shadow map) is re-created by three.
  const oldEnv = scene.environment;
  const gen = new PMREMGenerator(renderer);
  scene.environment = gen.fromScene(new RoomEnvironment(), 0.04).texture;
  gen.dispose();
  if (oldEnv) oldEnv.dispose();
  _shadowsWereEnabled = null; // force shader/shadow-map refresh on the new context
  applyShadows();
  applyPerformance({ force: true }); // re-create the drawing buffer at the right size / pixel ratio
  invalidate(3);
});

// OrbitControls applies wheel-zoom and keyboard pans inside its own handlers
// (it calls update() itself), so the loop's update() sees nothing — the
// controls' `change` event is the reliable "camera moved" signal.
controls.addEventListener('change', () => invalidateView(2));

// The render loop is the source of truth; these just nudge an immediate
// correction so a rapid drag-resize or a tab switch doesn't show stale pixels.
window.addEventListener('resize', () => applyPerformance()); // also re-applies the pixel-ratio cap after a devicePixelRatio change
document.addEventListener('visibilitychange', () => {
  _lastFrameTime = 0; // don't count the hidden time as one frame
  invalidateView();
});
window.addEventListener('focus', () => invalidateView());

// ===========================================================================
// Chrome wiring (model modal, mobile settings drawer, shortcuts, drag & drop)
// ===========================================================================
// Settings live in an always-visible left sidebar on desktop; model selection
// is a modal. On narrow screens the settings become a bottom sheet toggled from
// the topbar, and the canvas shrinks above it so the model re-centers and stays
// visible while sliders are dragged.
function openModels() {
  $('#models-modal').hidden = false;
  renderModelList(); // pick up previews captured while the dialog was closed
  const search = $('#model-search');
  // Only auto-focus with a real keyboard — on touch/Quest it would pop the OSK.
  if (search && window.matchMedia('(pointer: fine)').matches) {
    search.focus();
    search.select();
  }
}
function closeModels() {
  $('#models-modal').hidden = true;
}
function toggleSettings() {
  const p = $('#settings-panel');
  const willOpen = !p.classList.contains('open');
  p.classList.toggle('open', willOpen);
  $('#app').classList.toggle('settings-open', willOpen); // mobile: canvas shrinks above the sheet
}
function closeSettingsDrawer() {
  $('#settings-panel').classList.remove('open');
  $('#app').classList.remove('settings-open');
}

function wireDragAndDrop() {
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  canvasHolder.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    canvasHolder.classList.add('drop-active');
  });
  canvasHolder.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  canvasHolder.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) canvasHolder.classList.remove('drop-active');
  });
  canvasHolder.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    canvasHolder.classList.remove('drop-active');
    const file = e.dataTransfer.files?.[0];
    if (file) loadLocalFile(file);
  });
  // Dropping anywhere else on the page must not navigate away from the app.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
}

function wireChrome() {
  // Model selection modal
  $('#models-btn').addEventListener('click', openModels);
  const cur = $('#current-model');
  cur.addEventListener('click', openModels);
  cur.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openModels();
    }
  });
  $('#models-close').addEventListener('click', closeModels);
  $('#models-modal').querySelector('.modal-backdrop').addEventListener('click', closeModels);
  $('#refresh-btn').addEventListener('click', () => fetchModels());
  $('#model-search').addEventListener('input', renderModelList);

  // Settings
  $('#reset-settings-btn').addEventListener('click', resetAllSettings);
  $('#settings-toggle').addEventListener('click', toggleSettings);
  $('#settings-close').addEventListener('click', closeSettingsDrawer);

  // Errors
  $('#error-close').addEventListener('click', clearError);

  // Viewer shortcuts: double-click or F fits the camera to the model.
  renderer.domElement.addEventListener('dblclick', () => fitCameraToObject(modelContainer));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeModels();
      closeSettingsDrawer();
      return;
    }
    if (isTypingTarget(e) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'f' || e.key === 'F') fitCameraToObject(modelContainer);
    // Space toggles playback (a focused <button> already handles Space itself).
    if (e.code === 'Space' && anim.action && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      setPlaying(!anim.playing);
    }
  });

  wireTransport();
  wireGallery();
  wireDragAndDrop();
}

// ===========================================================================
// Init
// ===========================================================================
buildSettingsUI();
renderModelInfo(null);
persistSections();
wireChrome();
setupARButton();
applyAll();
showEmpty('Loading model list…', 'Hang on a moment.');
loadAllThumbs(thumbs).finally(() => fetchModels({ autoload: true, request: firstModelList })); // previews first so cards render with images

// Debug hook for development and automated checks only (dev server or ?debug).
if (DEBUG) {
  window.__viewer = {
    scene,
    camera,
    renderer,
    settings,
    anim,
    gallery,
    thumbs,
    loadModel,
    loadLocalFile,
    generateAllPreviews,
    ar,
    arPointers,
    modelContainer,
    groundMesh,
    get models() {
      return models;
    },
    get specs() {
      return _lastParsedData?.specsByPath || null;
    },
  };
}
