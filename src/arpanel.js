// Floating panel with the AR status, help line and buttons. Headset browsers do
// not show a page's HTML during an AR session (no WebXR DOM overlay on Quest),
// so the same text and actions are drawn on a canvas and placed in the scene.
import { CanvasTexture, Group, Matrix4, Mesh, MeshBasicMaterial, PlaneGeometry, Ray, SRGBColorSpace } from 'three';

const WIDTH = 800; // canvas pixels
const HEIGHT = 330;
const METRES = 0.5; // panel width in the room
const PAD = 24;
const FONT = 'system-ui, sans-serif';

/**
 * Rows of controls stacked along the bottom edge. Each item keeps its fields and
 * gets a rectangle; the widths in a row follow `weight` (default 1).
 */
export function layoutRows(rows, width, height) {
  const gap = 12;
  const h = rows.length > 1 ? 72 : 96;
  const top = height - PAD - rows.length * h - (rows.length - 1) * gap;
  return rows.flatMap((row, r) => {
    const total = row.reduce((sum, item) => sum + (item.weight ?? 1), 0);
    const unit = (width - 2 * PAD - gap * (row.length - 1)) / total;
    let x = PAD;
    return row.map((item) => {
      const rect = { ...item, x, y: top + r * (h + gap), w: unit * (item.weight ?? 1), h };
      x += rect.w + gap;
      return rect;
    });
  });
}

/** Id of the button at a canvas point, or null (labels have no id). */
export function buttonAt(rects, x, y) {
  return rects.find((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h)?.id ?? null;
}

const _inverse = new Matrix4();
const _localRay = new Ray();

export class ARPanel {
  object = new Group();
  #state = { status: '', help: '', hover: null };
  #dirty = true;
  #single = true;
  #canvas = document.createElement('canvas');
  #texture;
  #controls = [];

  constructor() {
    this.#canvas.width = WIDTH;
    this.#canvas.height = HEIGHT;
    this.#texture = new CanvasTexture(this.#canvas);
    this.#texture.colorSpace = SRGBColorSpace;
    this.#texture.anisotropy = 4;
    const material = new MeshBasicMaterial({ map: this.#texture, transparent: true, depthTest: false, depthWrite: false, toneMapped: false });
    const mesh = new Mesh(new PlaneGeometry(METRES, (METRES * HEIGHT) / WIDTH), material);
    mesh.renderOrder = 1000; // on top of the model, like the controls they are
    this.object.add(mesh);
    this.object.visible = false;
  }

  /** Change any of `status`, `help` (up to two lines, shown above a single row) and `hover` (a button id). */
  set(patch) {
    for (const [key, value] of Object.entries(patch)) {
      if (this.#state[key] === value) continue;
      this.#state[key] = value;
      this.#dirty = true;
    }
  }

  /** Replace the controls: rows of `{ id, label, active, danger, weight }`; without an id it is plain text. */
  setRows(rows) {
    this.#controls = layoutRows(rows, WIDTH, HEIGHT);
    this.#single = rows.length === 1;
    this.#dirty = true;
  }

  /** Move to `position` and face `head`; repaints only after a change. */
  update(position, head) {
    this.object.position.copy(position);
    this.object.lookAt(head);
    this.object.updateMatrixWorld();
    if (!this.#dirty) return;
    this.#dirty = false;
    this.#draw();
    this.#texture.needsUpdate = true;
  }

  /** What `ray` hits: `{ distance, button }` (button may be null), or null beside the panel. */
  pick(ray) {
    if (!this.object.visible) return null;
    _localRay.copy(ray).applyMatrix4(_inverse.copy(this.object.matrixWorld).invert());
    const distance = -_localRay.origin.z / _localRay.direction.z;
    if (!(distance > 0) || !Number.isFinite(distance)) return null;
    const px = WIDTH / METRES;
    const x = (_localRay.origin.x + _localRay.direction.x * distance) * px + WIDTH / 2;
    const y = HEIGHT / 2 - (_localRay.origin.y + _localRay.direction.y * distance) * px;
    if (x < 0 || x > WIDTH || y < 0 || y > HEIGHT) return null;
    return { distance, button: buttonAt(this.#controls, x, y) };
  }

  #draw() {
    const ctx = this.#canvas.getContext('2d');
    const { status, help, hover } = this.#state;
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    ctx.fillStyle = 'rgba(14, 18, 26, 0.88)';
    ctx.beginPath();
    ctx.roundRect(0, 0, WIDTH, HEIGHT, 28);
    ctx.fill();

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#ffffff';
    fitText(ctx, status, 600, this.#single ? 38 : 32, this.#single ? 60 : 38);
    ctx.fillStyle = '#cfe0ff';
    if (this.#single) help.split('\n').forEach((line, i) => fitText(ctx, line, 400, 28, 116 + i * 38));

    for (const { id, label, active, danger, x, y, w, h } of this.#controls) {
      if (id) {
        ctx.fillStyle = id === hover ? '#4c8dff' : danger ? '#6d2222' : active ? '#2f5fb3' : '#26324a';
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, 18);
        ctx.fill();
      }
      ctx.fillStyle = id ? '#ffffff' : '#cfe0ff';
      ctx.font = `600 ${this.#single ? 26 : 25}px ${FONT}`;
      ctx.fillText(label, x + w / 2, y + h / 2, w - (id ? 12 : 0));
    }
  }
}

/** Centre `text` at height `y`, in a smaller size if it is too long for the panel. */
function fitText(ctx, text, weight, size, y) {
  const room = WIDTH - 2 * PAD;
  ctx.font = `${weight} ${size}px ${FONT}`;
  const width = ctx.measureText(text).width;
  if (width > room) ctx.font = `${weight} ${Math.max(18, Math.floor((size * room) / width))}px ${FONT}`;
  ctx.fillText(text, WIDTH / 2, y, room);
}
