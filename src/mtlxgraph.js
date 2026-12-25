// MaterialX node graphs → pixels. Pure computation: no DOM, no three.js, so it
// is unit-tested in test/mtlx.test.js. mtlx.js supplies the decoded images and
// turns the result into textures.
//
// A graph is compiled once into a list of nodes in dependency order, then
// evaluated a block of pixels at a time: every node owns one Float64Array per
// component ("plane") and runs a tight loop over it. Evaluating pixel by pixel
// through closures that return small arrays gives the same numbers but is many
// times slower on a 2048² bake.

/** Pixels evaluated per step; small enough for all planes to stay in cache. */
export const BLOCK = 2048;

export const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

const toVec = (v) => (Array.isArray(v) ? v.map(Number) : typeof v === 'number' ? [v] : v && typeof v === 'object' && 'x' in v ? [v.x, v.y, v.z ?? 0] : [0]);

// ---- spec table index ----------------------------------------------------------
const indexes = new WeakMap();

const push = (map, key, value) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/**
 * One pass over the spec table, remembered per table: shader nodes by parent
 * path and input attributes by node path. Without it every mesh and every graph
 * node would scan the whole table again.
 *
 * @returns {{ shaders: Map<string, {path: string, id: string}[]>, inputs: Map<string, string[]> }}
 */
export function indexSpecs(specs) {
  let index = indexes.get(specs);
  if (index) return index;
  index = { shaders: new Map(), inputs: new Map() };
  for (const key in specs) {
    const slash = key.lastIndexOf('/');
    const dot = key.indexOf('.', slash + 1);
    if (dot < 0) {
      const id = specs[key + '.info:id']?.fields?.default;
      if (typeof id === 'string') push(index.shaders, key.slice(0, slash), { path: key, id });
    } else if (key.startsWith('.inputs:', dot)) push(index.inputs, key.slice(0, dot), key);
  }
  indexes.set(specs, index);
  return index;
}

/** Split a connection path into the source node and its output name. */
export const parseConn = (c) => {
  const i = c.indexOf('.outputs:');
  return i < 0 ? { node: c, out: 'out' } : { node: c.slice(0, i), out: c.slice(i + 9) };
};

const nodeId = (specs, nodePath) => String(specs[`${nodePath}.info:id`]?.fields?.default || '');

function imageFile(specs, nodePath) {
  const file = specs[`${nodePath}.inputs:file`]?.fields?.default;
  return (typeof file === 'string' ? file : file?.path) || null;
}

/**
 * First image node upstream of a node (used for normal maps, which three
 * decodes itself — the ×2−1 math in the graph must not be baked).
 */
export function firstUpstreamImage(specs, nodePath, seen = new Set()) {
  if (seen.has(nodePath)) return null;
  seen.add(nodePath);
  const id = nodeId(specs, nodePath);
  if (/^ND_image_/.test(id) || id === 'UsdUVTexture') return imageFile(specs, nodePath);
  for (const key of indexSpecs(specs).inputs.get(nodePath) || []) {
    const c = specs[key]?.fields?.connectionPaths?.[0];
    if (!c) continue;
    const found = firstUpstreamImage(specs, parseConn(c).node, seen);
    if (found) return found;
  }
  return null;
}

// ---- kernels -------------------------------------------------------------------
// One loop per operation (rather than one generic loop taking a callback), so
// each stays monomorphic and the engine can compile it to straight arithmetic.
const KERNELS = {
  add: (o, a, b, n) => {
    for (let i = 0; i < n; i++) o[i] = a[i] + b[i];
  },
  subtract: (o, a, b, n) => {
    for (let i = 0; i < n; i++) o[i] = a[i] - b[i];
  },
  multiply: (o, a, b, n) => {
    for (let i = 0; i < n; i++) o[i] = a[i] * b[i];
  },
  divide: (o, a, b, n) => {
    for (let i = 0; i < n; i++) o[i] = b[i] !== 0 ? a[i] / b[i] : 0;
  },
  min: (o, a, b, n) => {
    for (let i = 0; i < n; i++) o[i] = Math.min(a[i], b[i]);
  },
  max: (o, a, b, n) => {
    for (let i = 0; i < n; i++) o[i] = Math.max(a[i], b[i]);
  },
  power: (o, a, b, n) => {
    for (let i = 0; i < n; i++) o[i] = Math.pow(Math.max(a[i], 0), b[i]);
  },
};

function mixKernel(o, bg, fg, m, n) {
  for (let i = 0; i < n; i++) o[i] = bg[i] + (fg[i] - bg[i]) * m[i];
}

// Colour conversions follow MaterialX semantics: all channels, hue included, 0..1.
function rgbToHsvKernel([oh, os, ov], [ir, ig, ib], n) {
  for (let i = 0; i < n; i++) {
    const r = ir[i];
    const g = ig[i];
    const b = ib[i];
    const max = Math.max(r, g, b);
    const d = max - Math.min(r, g, b);
    let h = 0;
    if (d > 0) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
      if (h < 0) h += 1;
    }
    oh[i] = h;
    os[i] = max > 0 ? d / max : 0;
    ov[i] = max;
  }
}

function hsvToRgbKernel([or, og, ob], [ih, is, iv], n) {
  for (let i = 0; i < n; i++) {
    const h = ((ih[i] % 1) + 1) % 1;
    const s = clamp01(is[i]);
    const v = clamp01(iv[i]);
    const sector = Math.floor(h * 6);
    const f = h * 6 - sector;
    const p = v * (1 - s);
    const q = v * (1 - f * s);
    const t = v * (1 - (1 - f) * s);
    const k = sector >= 0 ? sector % 6 : 5;
    or[i] = k === 0 || k === 5 ? v : k === 1 ? q : k === 4 ? t : p;
    og[i] = k === 1 || k === 2 ? v : k === 0 ? t : k === 3 ? q : p;
    ob[i] = k === 3 || k === 4 ? v : k === 2 ? t : k === 5 ? q : p;
  }
}

function saturateKernel(o, a, n) {
  for (let i = 0; i < n; i++) o[i] = clamp01(a[i]);
}

// ---- graph compilation ---------------------------------------------------------
const CHANNEL = { r: 0, g: 1, b: 2, a: 3 };
const SEPARATE_CHANNEL = { outr: 0, outg: 1, outb: 2, outa: 3, outx: 0, outy: 1, outz: 2, outw: 3 };

// Reading a component a value does not have yields NaN (stored as 0).
const MISSING = new Float64Array(BLOCK).fill(NaN);
const planeOf = (node, i) => node.planes[i] || MISSING;
// Component `i` with single-component values broadcast to every channel.
const broadcast = (node, i) => (node.planes.length === 1 ? node.planes[0] : planeOf(node, i));
const newPlanes = (n) => Array.from({ length: n }, () => new Float64Array(BLOCK));

/**
 * Compile the graph feeding `nodePath`'s output. Throws on node types the
 * viewer does not know, which callers treat as "leave the material alone".
 *
 * Nodes are `{ planes, run?, constant, image?, channel? }`; `steps` lists the
 * ones that must run per block, in dependency order.
 *
 * @param {(text: string) => void} [note] receives remarks about approximations
 * @returns {{ root: object, steps: object[], files: string[] }}
 */
export function compileGraph(specs, nodePath, outName, note = () => {}) {
  const memo = new Map();
  const steps = [];
  const files = [];

  const constant = (value) => ({ planes: toVec(value).map((v) => new Float64Array(BLOCK).fill(v)), constant: true });
  // Rearranged components of other nodes: shares their planes, nothing to run.
  const view = (planes, args) => ({ planes, constant: args.every((a) => a.constant) });

  function op(width, args, run) {
    const node = { planes: newPlanes(width), run, constant: args.every((a) => a.constant) };
    // Constant sub-graphs are folded: computed here once, never per block.
    if (node.constant) run(node.planes, BLOCK);
    else steps.push(node);
    return node;
  }

  const binary = (kernel, a, b) =>
    op(Math.max(a.planes.length, b.planes.length), [a, b], (out, n) => {
      for (let i = 0; i < out.length; i++) kernel(out[i], broadcast(a, i), broadcast(b, i), n);
    });

  function image(path, output, isFloat) {
    const file = imageFile(specs, path);
    if (!file) throw new Error(`image node ${path} has no file`);
    let index = files.indexOf(file);
    if (index < 0) index = files.push(file) - 1;
    const channel = CHANNEL[output] ?? (isFloat ? 0 : null);
    const node = {
      planes: newPlanes(channel === null ? 3 : 1),
      constant: false,
      image: index,
      channel,
      run(out, n, pixels, start) {
        const data = pixels[index];
        for (let c = 0; c < out.length; c++) {
          const plane = out[c];
          for (let i = 0, p = start * 4 + (channel ?? c); i < n; i++, p += 4) plane[i] = data[p] / 255;
        }
      },
    };
    steps.push(node);
    return node;
  }

  function compile(path, output) {
    const key = `${path}#${output}`;
    if (memo.has(key)) return memo.get(key);
    const node = build(path, output);
    memo.set(key, node);
    return node;
  }

  function build(path, output) {
    const id = nodeId(specs, path);
    const base = id.replace(/^ND_/, '');
    const input = (name, fallback) => {
      const fields = specs[`${path}.inputs:${name}`]?.fields;
      if (fields?.connectionPaths?.length) {
        const c = parseConn(fields.connectionPaths[0]);
        return compile(c.node, c.out);
      }
      return constant(fields?.default ?? fallback);
    };

    if (/^image_/.test(base) || id === 'UsdUVTexture') return image(path, output, /_float$/.test(base));

    const arithmetic = /^(add|subtract|multiply|divide|min|max|power)_/.exec(base)?.[1];
    if (arithmetic) {
      const fallback = ['multiply', 'divide', 'power'].includes(arithmetic) ? 1 : 0;
      return binary(KERNELS[arithmetic], input('in1', fallback), input('in2', fallback));
    }
    if (/^(dot_|convert_|swizzle_|normalmap)/.test(base)) return input('in', [0, 0, 0]);
    if (/^constant_/.test(base)) return input('value', 0);
    if (/^rgbtohsv/.test(base) || /^hsvtorgb/.test(base)) {
      const kernel = base.startsWith('rgb') ? rgbToHsvKernel : hsvToRgbKernel;
      const a = input('in', [0, 0, 0]);
      const planes = [planeOf(a, 0), planeOf(a, 1), planeOf(a, 2)];
      return op(3, [a], (out, n) => kernel(out, planes, n));
    }
    if (/^separate[234]/.test(base)) {
      const a = input('in', [0, 0, 0]);
      return view([planeOf(a, Math.min(SEPARATE_CHANNEL[output] ?? 0, a.planes.length - 1))], [a]);
    }
    if (/^combine[23]/.test(base)) {
      const args = (base.startsWith('combine2') ? ['in1', 'in2'] : ['in1', 'in2', 'in3']).map((name) => input(name, 0));
      return view(
        args.map((a) => planeOf(a, 0)),
        args
      );
    }
    if (/^mix_/.test(base)) {
      const bg = input('bg', 0);
      const fg = input('fg', 0);
      const mix = input('mix', 0);
      return op(Math.max(bg.planes.length, fg.planes.length), [bg, fg, mix], (out, n) => {
        for (let i = 0; i < out.length; i++) mixKernel(out[i], broadcast(bg, i), broadcast(fg, i), planeOf(mix, 0), n);
      });
    }
    if (/^clamp_/.test(base)) {
      const a = input('in', 0);
      const low = input('low', 0);
      return binary(KERNELS.max, binary(KERNELS.min, a, input('high', 1)), low);
    }
    if (/^invert_/.test(base)) {
      const a = input('in', 0);
      return binary(KERNELS.subtract, input('amount', 1), a);
    }
    if (/^luminance_/.test(base)) {
      const a = input('in', [0, 0, 0]);
      const [r, g, b] = [0, 1, 2].map((i) => a.planes[i] || planeOf(a, 0));
      return op(1, [a], ([out], n) => {
        for (let i = 0; i < n; i++) out[i] = 0.2126 * r[i] + 0.7152 * g[i] + 0.0722 * b[i];
      });
    }
    if (/^saturate_/.test(base)) {
      const a = input('in', [0, 0, 0]);
      return op(a.planes.length, [a], (out, n) => {
        for (let c = 0; c < out.length; c++) saturateKernel(out[c], a.planes[c], n);
      });
    }
    // RealityKit-only nodes: these sample the real environment / camera
    // background on Apple devices. Approximate with neutral values and say so.
    if (base === 'realitykit_environment_radiance') {
      note('environment radiance approximated as base colour × ambient');
      return output === 'specularRadiance' ? constant([0.03, 0.03, 0.03]) : binary(KERNELS.multiply, input('baseColor', [1, 1, 1]), constant(0.55));
    }
    if (base === 'realitykit_background_blur_color3') {
      note('camera-background blur approximated as neutral grey');
      return constant([0.45, 0.45, 0.45]);
    }
    throw new Error(`Unsupported MaterialX node ${id || '(untyped)'} at ${path}`);
  }

  const root = compile(nodePath, outName);
  return { root, steps, files };
}

/** The value of a graph that references no image, one number per component. */
export const constantValue = ({ root }) => root.planes.map((p) => p[0]);

/**
 * Evaluate `count` pixels (at most BLOCK) from pixel `start` into the RGBA
 * bytes `out`. `pixels[i]` holds the RGBA bytes of the graph's `files[i]`, all
 * at the output resolution. With one channel the value is written to R, G and B.
 */
export function bakeBlock({ root, steps }, pixels, out, start, count, channels) {
  for (const node of steps) node.run(node.planes, count, pixels, start);
  const r = planeOf(root, 0);
  const g = (channels > 1 && root.planes[1]) || r;
  const b = (channels > 1 && root.planes[2]) || r;
  for (let i = 0, o = start * 4; i < count; i++, o += 4) {
    out[o] = clamp01(r[i]) * 255;
    out[o + 1] = clamp01(g[i]) * 255;
    out[o + 2] = clamp01(b[i]) * 255;
    out[o + 3] = 255;
  }
}
