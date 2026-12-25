// MaterialX fallback for three.js's USD composer.
//
// The composer understands UsdUVTexture nodes wired directly into a
// UsdPreviewSurface. Many exporters instead author small MaterialX graphs
// (ND_image → ND_rgbtohsv → … → ND_mix) — e.g. a "recolour" material variant —
// which the composer cannot follow, leaving the input untextured (white).
//
// This module resolves each mesh's bound material from the parsed spec table,
// finds surface inputs that are driven by such graphs, evaluates the graph for
// every pixel (mtlxgraph.js, a small MaterialX node set), bakes the result to a
// canvas and assigns it as the material's map. Unsupported nodes throw; the
// caller treats that as "leave the material as the composer built it".

import { CanvasTexture, SRGBColorSpace, NoColorSpace, RepeatWrapping } from 'three';
import { MATERIAL_BINDING_REL as REL, stripVariantSegments } from './usd.js';
import { materialsOf, texturesOf } from './utils.js';
import { BLOCK, clamp01, indexSpecs, parseConn, firstUpstreamImage, compileGraph, constantValue, bakeBlock } from './mtlxgraph.js';

const MAX_BAKE = 2048; // per-side cap: keeps CPU/GPU cost sane on headsets
const SLICE_MS = 24; // longest stretch of baking before the browser gets a turn

// PreviewSurface input -> three.js material slot
const SLOTS = {
  diffuseColor: { prop: 'map', srgb: true, channels: 3 },
  emissiveColor: { prop: 'emissiveMap', srgb: true, channels: 3 },
  normal: { prop: 'normalMap', srgb: false, channels: 3, imageOnly: true },
  // `sampled`: the channel three reads from this map.
  roughness: { prop: 'roughnessMap', srgb: false, channels: 1, scalar: 'roughness', sampled: 1 },
  metallic: { prop: 'metalnessMap', srgb: false, channels: 1, scalar: 'metalness', sampled: 2 },
  occlusion: { prop: 'aoMap', srgb: false, channels: 1, sampled: 0 },
};

function variantSegmentsMatch(path, selections) {
  // Sets with a single option are not enumerated (nothing to choose) but are
  // still composed, so only a known, different selection rules a binding out.
  for (const m of path.matchAll(/\/\{([^=}]+)=([^}]*)\}/g)) if (m[1] in selections && selections[m[1]] !== m[2]) return false;
  return true;
}

// composed mesh path -> bound material path, honouring the selected variants
// (variant-scoped bindings override base ones).
function resolveBindings(specs, selections) {
  const base = new Map();
  const scoped = new Map();
  for (const k in specs) {
    if (!k.endsWith(REL)) continue;
    const target = specs[k]?.fields?.targetPaths?.[0];
    if (!target) continue;
    const prim = k.slice(0, -REL.length);
    if (prim.includes('/{')) {
      if (variantSegmentsMatch(prim, selections)) scoped.set(stripVariantSegments(prim), target);
    } else base.set(prim, target);
  }
  return new Map([...base, ...scoped]);
}

// Bindings grouped by their prim's own name, the least a mesh has to match.
function groupByName(bindings) {
  const groups = new Map();
  for (const [path, target] of bindings) {
    const segments = path.split('/').filter(Boolean);
    const name = segments.at(-1);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push({ segments, target });
  }
  return groups;
}

// Match a composed mesh to a spec path by its trailing name segments.
function materialPathFor(mesh, bindingsByName) {
  const candidates = bindingsByName.get(mesh.name || '');
  if (!candidates) return null;
  const segs = [];
  for (let o = mesh; o && !o.isScene; o = o.parent) segs.unshift(o.name || '');
  let best = null;
  let bestScore = 0;
  for (const { segments: ps, target } of candidates) {
    let score = 0;
    while (score < ps.length && score < segs.length && ps.at(-1 - score) === segs.at(-1 - score)) score++;
    if (score > bestScore) {
      bestScore = score;
      best = target;
    }
  }
  return best;
}

// Surface shader kinds we understand and how their inputs map to slots.
const SURFACE_KINDS = [
  {
    match: (id) => id.includes('PreviewSurface'),
    inputs: { diffuseColor: 'diffuseColor', emissiveColor: 'emissiveColor', normal: 'normal', roughness: 'roughness', metallic: 'metallic', occlusion: 'occlusion' },
  },
  {
    match: (id) => id.includes('realitykit_pbr_surfaceshader'),
    inputs: { baseColor: 'diffuseColor', emissiveColor: 'emissiveColor', normal: 'normal', roughness: 'roughness', metallic: 'metallic', ambientOcclusion: 'occlusion' },
  },
  { match: (id) => id.includes('realitykit_unlit_surfaceshader'), inputs: { color: 'diffuseColor' }, unlit: true },
];

const findShaderNodes = (specs, matPath) => indexSpecs(specs).shaders.get(matPath) || [];

function findSurfaceShader(specs, matPath) {
  for (const node of findShaderNodes(specs, matPath)) {
    const kind = SURFACE_KINDS.find((s) => s.match(node.id));
    if (kind) return { path: node.path, ...kind };
  }
  return null;
}

// ---- images --------------------------------------------------------------------
function findAsset(assets, fname, basePath) {
  if (assets[fname]) return assets[fname];
  const joined = basePath ? `${basePath}/${fname}` : fname;
  if (assets[joined]) return assets[joined];
  const clean = fname.replace(/^\.\//, '');
  const key = Object.keys(assets).find((k) => k === clean || k.endsWith('/' + clean));
  return key ? assets[key] : null;
}

function newCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/** Size at which images of these dimensions are baked (longest side ≤ MAX_BAKE). */
function bakeSize(images) {
  const w = Math.max(...images.map((i) => i.width));
  const h = Math.max(...images.map((i) => i.height));
  const s = Math.min(1, MAX_BAKE / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) };
}

/**
 * Decoded images of one material. Its slots usually sample the same few files
 * (one packed map for roughness and metalness, say), so each file is decoded
 * and read back once; dispose() frees them before the next material.
 */
function createImageSet(assets, basePath) {
  const bitmaps = new Map();
  const pixels = new Map();
  return {
    has: (file) => !!findAsset(assets, file, basePath),
    bitmap(file) {
      if (!bitmaps.has(file)) bitmaps.set(file, createImageBitmap(new Blob([findAsset(assets, file, basePath)])));
      return bitmaps.get(file);
    },
    async pixels(file, width, height) {
      const key = `${width}x${height}|${file}`;
      if (!pixels.has(key)) {
        const g = newCanvas(width, height).getContext('2d', { willReadFrequently: true });
        g.drawImage(await this.bitmap(file), 0, 0, width, height);
        pixels.set(key, g.getImageData(0, 0, width, height).data);
      }
      return pixels.get(key);
    },
    /** A plain copy of the image, for inputs three samples as they are. */
    async copy(file) {
      const bitmap = await this.bitmap(file);
      const { width, height } = bakeSize([bitmap]);
      const canvas = newCanvas(width, height);
      canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
      return canvas;
    },
    dispose() {
      for (const p of bitmaps.values()) p.then((b) => b.close?.()).catch(() => {});
    },
  };
}

// ---- baking ----------------------------------------------------------------------
/** Evaluate a compiled graph to a canvas; null if `isStale` turned true meanwhile. */
async function bakeGraph(graph, images, channels, { onStatus, isStale }) {
  onStatus?.('Decoding MaterialX textures…');
  const { width, height } = bakeSize(await Promise.all(graph.files.map((f) => images.bitmap(f))));
  const pixels = await Promise.all(graph.files.map((f) => images.pixels(f, width, height)));
  const out = new ImageData(width, height);
  const total = width * height;
  let sliceStart = performance.now();
  for (let start = 0; start < total; start += BLOCK) {
    bakeBlock(graph, pixels, out.data, start, Math.min(BLOCK, total - start), channels);
    if (performance.now() - sliceStart < SLICE_MS) continue;
    onStatus?.(`Baking MaterialX texture… ${Math.round((start / total) * 100)}%`);
    await new Promise((r) => setTimeout(r)); // keep the UI responsive
    if (isStale?.()) return null;
    sliceStart = performance.now();
  }
  const canvas = newCanvas(width, height);
  canvas.getContext('2d').putImageData(out, 0, 0);
  return canvas;
}

function makeTexture(canvas, srgb, like) {
  const t = new CanvasTexture(canvas);
  t.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
  t.wrapS = t.wrapT = RepeatWrapping;
  if (like) {
    t.flipY = like.flipY;
    t.wrapS = like.wrapS;
    t.wrapT = like.wrapT;
    t.repeat.copy(like.repeat);
    t.offset.copy(like.offset);
  }
  t.needsUpdate = true;
  return t;
}

/** Apply a graph without any image: one value for the whole surface. */
function applyConstant(material, slot, value) {
  if (slot.scalar) material[slot.scalar] = clamp01(value[0]);
  else if (slot.prop === 'map') material.color.setRGB(clamp01(value[0]), clamp01(value[1] ?? value[0]), clamp01(value[2] ?? value[0]), SRGBColorSpace);
  material.needsUpdate = true;
}

/**
 * Bake MaterialX-driven surface inputs for every mesh in `group` whose bound
 * material the composer left untextured. Returns the number of maps applied.
 *
 * `cache` (bake key -> canvas) must belong to one source file: keys only
 * identify the variant selection and material path, not the file. `isStale`
 * is polled so that a superseded load stops baking.
 */
export async function applyMaterialXFallbacks(group, specs, assets, selections, basePath = '', { onStatus, cache = new Map(), isStale } = {}) {
  const result = { applied: 0, notes: [] };
  if (!specs || !group || !indexSpecs(specs).shaders.size) return result;
  const bindings = groupByName(resolveBindings(specs, selections));
  if (!bindings.size) return result;
  const selKey = JSON.stringify(selections);
  const notes = new Set();
  const done = new Set(); // material objects already processed

  const meshes = [];
  group.traverse((o) => {
    if (o.isMesh) meshes.push(o);
  });

  for (const mesh of meshes) {
    const pending = materialsOf(mesh).filter((m) => !done.has(m));
    const matPath = pending.length && materialPathFor(mesh, bindings);
    if (!matPath) continue;
    const surface = findSurfaceShader(specs, matPath);
    if (!surface) continue;
    const matName = matPath.slice(matPath.lastIndexOf('/') + 1);

    // Which shader node feeds each slot. Unlit RealityKit surfaces carry only a
    // colour; their normal/roughness live on the environment-radiance node.
    const feeds = Object.entries(surface.inputs).map(([inputName, slotName]) => ({ shader: surface.path, inputName, slot: SLOTS[slotName] }));
    if (surface.unlit) {
      const rad = findShaderNodes(specs, matPath).find((n) => n.id.includes('realitykit_environment_radiance'));
      if (rad) feeds.push({ shader: rad.path, inputName: 'normal', slot: SLOTS.normal }, { shader: rad.path, inputName: 'roughness', slot: SLOTS.roughness });
      notes.add(`"${matName}" is a RealityKit unlit material — shown lit, as an approximation`);
    }

    const images = createImageSet(assets, basePath);
    try {
      for (const material of pending) {
        done.add(material);
        for (const { shader, inputName, slot } of feeds) {
          if (isStale?.()) return result;
          if (material[slot.prop]) continue; // the composer already resolved it
          const conn = specs[`${shader}.inputs:${inputName}`]?.fields?.connectionPaths?.[0];
          if (!conn) continue;
          const { node, out } = parseConn(conn);
          if (specs[`${node}.info:id`]?.fields?.default === 'UsdUVTexture') continue; // composer territory; nothing we can add

          const key = `${selKey}|${matPath}|${inputName}`;
          try {
            let canvas = cache.get(key);
            if (!canvas && slot.imageOnly) {
              const file = firstUpstreamImage(specs, node);
              if (!file || !images.has(file)) continue;
              canvas = await images.copy(file);
            } else if (!canvas) {
              const graph = compileGraph(specs, node, out, (text) => notes.add(`"${matName}": ${text}`));
              if (!graph.files.length) {
                applyConstant(material, slot, constantValue(graph));
                result.applied++;
                continue;
              }
              const missing = graph.files.filter((f) => !images.has(f));
              if (missing.length) throw new Error(`missing texture(s) ${missing.join(', ')}`);
              const { image, channel } = graph.root;
              // A plain image whose channel three samples itself needs no evaluation.
              const plain = image !== undefined && (channel === null || channel === slot.sampled);
              canvas = plain ? await images.copy(graph.files[image]) : await bakeGraph(graph, images, slot.channels, { onStatus, isStale });
              if (!canvas) return result; // superseded
            }
            cache.set(key, canvas);
            material[slot.prop] = makeTexture(canvas, slot.srgb, texturesOf(material)[0]);
            if (slot.scalar) material[slot.scalar] = 1; // let the map carry the value
            if (slot.prop === 'map') material.color.setRGB(1, 1, 1);
            material.needsUpdate = true;
            result.applied++;
          } catch (e) {
            console.warn(`MaterialX fallback skipped for ${matPath} (${inputName}):`, e.message);
            notes.add(`"${matName}" (${inputName}): ${e.message}`);
          }
        }
      }
    } finally {
      images.dispose();
    }
  }
  result.notes = [...notes];
  return result;
}
