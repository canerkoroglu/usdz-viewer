// Unit tests for the MaterialX graph evaluator in src/mtlxgraph.js.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { BLOCK, indexSpecs, firstUpstreamImage, compileGraph, constantValue, bakeBlock } from '../src/mtlxgraph.js';

/** Spec table for `{ name: [id, { input: value | '<node.output>' }] }` nodes under /M. */
function graph(nodes) {
  const specs = {};
  for (const [name, [id, inputs]] of Object.entries(nodes)) {
    specs[`/M/${name}`] = { fields: { typeName: 'Shader' } };
    specs[`/M/${name}.info:id`] = { fields: { default: id } };
    for (const [input, value] of Object.entries(inputs)) {
      const link = typeof value === 'string' && /^<(\w+)\.(\w+)>$/.exec(value);
      specs[`/M/${name}.inputs:${input}`] = { fields: link ? { connectionPaths: [`/M/${link[1]}.outputs:${link[2]}`] } : { default: value } };
    }
  }
  return specs;
}

/** Bake `node.output` over RGB pixels given as [r, g, b] bytes per file. */
function bake(specs, node, output, images, channels = 3) {
  const compiled = compileGraph(specs, `/M/${node}`, output);
  const pixels = compiled.files.map((f) => Uint8ClampedArray.from(images[f].flatMap((p) => [...p, 255])));
  const count = pixels[0].length / 4;
  const out = new Uint8ClampedArray(count * 4);
  for (let start = 0; start < count; start += BLOCK) bakeBlock(compiled, pixels, out, start, Math.min(BLOCK, count - start), channels);
  return Array.from({ length: count }, (_, i) => [...out.subarray(i * 4, i * 4 + 4)]);
}

const COLORS = [
  [255, 0, 0],
  [0, 255, 0],
  [0, 0, 255],
  [200, 120, 40],
  [10, 200, 180],
  [90, 90, 90],
  [0, 0, 0],
  [255, 255, 255],
];

describe('MaterialX graph evaluation', () => {
  it('hue shifts colours through rgbtohsv / add / hsvtorgb', () => {
    const specs = graph({
      Img: ['ND_image_color3', { file: 'a.png' }],
      Hsv: ['ND_rgbtohsv_color3', { in: '<Img.out>' }],
      Shift: ['ND_add_color3', { in1: '<Hsv.out>', in2: [1 / 3, 0, 0] }],
      Rgb: ['ND_hsvtorgb_color3', { in: '<Shift.out>' }],
    });
    const out = bake(specs, 'Rgb', 'out', { 'a.png': COLORS });
    assert.deepEqual(out.slice(0, 3), [
      [0, 255, 0, 255],
      [0, 0, 255, 255],
      [255, 0, 0, 255],
    ]);
    assert.deepEqual(out.slice(5), [
      [90, 90, 90, 255],
      [0, 0, 0, 255],
      [255, 255, 255, 255],
    ]);
  });

  it('converts to HSV and back without changing the image', () => {
    const specs = graph({
      Img: ['ND_image_color3', { file: 'a.png' }],
      Hsv: ['ND_rgbtohsv_color3', { in: '<Img.out>' }],
      Rgb: ['ND_hsvtorgb_color3', { in: '<Hsv.out>' }],
    });
    assert.deepEqual(
      bake(specs, 'Rgb', 'out', { 'a.png': COLORS }),
      COLORS.map((c) => [...c, 255])
    );
  });

  it('mixes two images by one channel of a third', () => {
    const specs = graph({
      A: ['ND_image_color3', { file: 'a.png' }],
      B: ['ND_image_color3', { file: 'b.png' }],
      Mask: ['ND_image_color3', { file: 'm.png' }],
      Sep: ['ND_separate3_color3', { in: '<Mask.out>' }],
      Mix: ['ND_mix_color3', { bg: '<A.out>', fg: '<B.out>', mix: '<Sep.outg>' }],
    });
    const fill = (c) => [c, c, c];
    const images = {
      'a.png': fill([0, 100, 200]),
      'b.png': fill([200, 100, 0]),
      'm.png': [
        [255, 0, 0],
        [0, 255, 0],
        [0, 51, 0],
      ],
    };
    assert.deepEqual(bake(specs, 'Mix', 'out', images), [
      [0, 100, 200, 255],
      [200, 100, 0, 255],
      [40, 100, 160, 255],
    ]);
  });

  it('writes a single channel to R, G and B and clamps to 0..1', () => {
    const specs = graph({
      Img: ['ND_image_color3', { file: 'a.png' }],
      Sep: ['ND_separate3_color3', { in: '<Img.out>' }],
      Mul: ['ND_multiply_float', { in1: '<Sep.outr>', in2: 2 }],
    });
    const images = {
      'a.png': [
        [50, 1, 2],
        [200, 3, 4],
      ],
    };
    assert.deepEqual(bake(specs, 'Mul', 'out', images, 1), [
      [100, 100, 100, 255],
      [255, 255, 255, 255],
    ]);
  });

  it('gives every pixel its own value across block boundaries', () => {
    const specs = graph({ Img: ['ND_image_color3', { file: 'a.png' }], Inv: ['ND_invert_color3', { in: '<Img.out>' }] });
    const pixels = Array.from({ length: BLOCK * 2 + 7 }, (_, i) => [i % 256, (i >> 3) % 256, (i >> 8) % 256]);
    assert.deepEqual(
      bake(specs, 'Inv', 'out', { 'a.png': pixels }),
      pixels.map((p) => [...p.map((v) => 255 - v), 255])
    );
  });

  it('folds graphs without images to a constant', () => {
    const specs = graph({
      A: ['ND_constant_color3', { value: [0.25, 0.5, 1] }],
      B: ['ND_multiply_color3', { in1: '<A.out>', in2: 0.5 }],
    });
    const compiled = compileGraph(specs, '/M/B', 'out');
    assert.deepEqual(compiled.files, []);
    assert.equal(compiled.steps.length, 0, 'nothing left to run per block');
    assert.deepEqual(constantValue(compiled), [0.125, 0.25, 0.5]);
  });

  it('decodes a file used by several nodes once', () => {
    const specs = graph({
      A: ['ND_image_color3', { file: 'a.png' }],
      B: ['ND_image_color3', { file: { path: 'a.png' } }],
      Sum: ['ND_add_color3', { in1: '<A.out>', in2: '<B.out>' }],
    });
    assert.deepEqual(compileGraph(specs, '/M/Sum', 'out').files, ['a.png']);
  });

  it('rejects unknown nodes and reports approximations', () => {
    const specs = graph({ X: ['ND_noise3d_color3', {}], Blur: ['ND_realitykit_background_blur_color3', {}] });
    assert.throws(() => compileGraph(specs, '/M/X', 'out'), /Unsupported MaterialX node ND_noise3d_color3/);
    const notes = [];
    compileGraph(specs, '/M/Blur', 'out', (n) => notes.push(n));
    assert.match(notes[0], /neutral grey/);
  });
});

describe('spec table index', () => {
  const specs = graph({
    Img: ['ND_image_vector3', { file: 'n.png' }],
    Scale: ['ND_multiply_vector3', { in1: '<Img.out>', in2: 2 }],
    Loop: ['ND_add_vector3', { in1: '<Loop.out>' }],
  });
  it('lists shaders by material and inputs by node, once per table', () => {
    const index = indexSpecs(specs);
    assert.deepEqual(
      index.shaders.get('/M').map((s) => s.path),
      ['/M/Img', '/M/Scale', '/M/Loop']
    );
    assert.deepEqual(index.inputs.get('/M/Scale'), ['/M/Scale.inputs:in1', '/M/Scale.inputs:in2']);
    assert.equal(indexSpecs(specs), index);
  });
  it('finds the image upstream of a normal map and survives cycles', () => {
    assert.equal(firstUpstreamImage(specs, '/M/Scale'), 'n.png');
    assert.equal(firstUpstreamImage(specs, '/M/Loop'), null);
  });
});
