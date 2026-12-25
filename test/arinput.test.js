// Unit tests for the AR pointing and gesture maths in src/arinput.js.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Euler, Matrix4, Quaternion, Ray, Vector3 } from 'three';

import { arClipPlanes, headingOf, layOnSurface, PanelFollower, rayToModel, rayToSurface, surfaceNormal, twoHandChange } from '../src/arinput.js';
import { buttonAt, layoutRows } from '../src/arpanel.js';

const v = (x, y, z) => new Vector3(x, y, z);
const near = (actual, expected, tolerance = 1e-6) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not close to ${expected}`);
const nearVec = (actual, expected, tolerance = 1e-6) => expected.toArray().forEach((n, i) => near(actual.toArray()[i], n, tolerance));
const rayTo = (origin, point) => new Ray(origin, point.clone().sub(origin).normalize());
const UP = v(0, 1, 0);

describe('arClipPlanes', () => {
  it('shows models at arm’s length and across a room whatever their size', () => {
    for (const radius of [0.005, 0.25, 5, 30]) {
      const { near: n, far } = arClipPlanes(radius);
      assert.ok(n <= 0.1, `near ${n} for radius ${radius}`);
      assert.ok(far >= 200, `far ${far} for radius ${radius}`);
    }
  });
  it('reaches past a very large model', () => {
    assert.ok(arClipPlanes(500).far >= 4000);
  });
});

describe('rayToModel', () => {
  const at = (x, y, z, scale = 1) => new Matrix4().compose(v(x, y, z), new Quaternion(), v(scale, scale, scale));

  it('measures the distance to the scaled box', () => {
    // 2 m cube shrunk to 0.2 m, 1 m ahead: its front face is 0.9 m away.
    near(rayToModel(rayTo(v(0, 0.1, 0), v(0, 0.1, -1)), at(0, 0, -1, 0.1), v(2, 2, 2)), 0.9);
  });
  it('misses beside, behind and above the model', () => {
    const size = v(0.2, 0.2, 0.2);
    assert.equal(rayToModel(rayTo(v(0, 0.1, 0), v(0.5, 0.1, -1)), at(0, 0, -1), size), null);
    assert.equal(rayToModel(rayTo(v(0, 0.1, 0), v(0, 0.1, 1)), at(0, 0, -1), size), null);
    assert.equal(rayToModel(rayTo(v(0, 0.5, 0), v(0, 0.5, -1)), at(0, 0, -1), size), null);
  });
  it('thickens tiny and flat models so they can be picked', () => {
    const ray = rayTo(v(0.02, 0.02, 0), v(0.02, 0.02, -1));
    assert.notEqual(rayToModel(ray, at(0, 0, -1), v(0.01, 0, 0.01)), null);
    assert.equal(rayToModel(ray, at(0, 0, -1), v(0.01, 0, 0.01), 0.001), null);
  });
  it('ignores a model the ray starts in', () => {
    assert.equal(rayToModel(rayTo(v(0, 1, 0), v(0, 1, -1)), at(0, 0, 0), v(10, 5, 10)), null);
  });
  it('survives a zero scale', () => {
    assert.equal(rayToModel(rayTo(v(0, 1, 0), v(0, 1, -1)), at(0, 0, -1, 0), v(1, 1, 1)), null);
  });
});

describe('rayToSurface', () => {
  const target = new Vector3();
  it('finds the point on the surface', () => {
    nearVec(rayToSurface(rayTo(v(0, 1, 0), v(0.5, 0, -1)), v(9, 0, 9), UP, target), v(0.5, 0, -1));
  });
  it('gives up at the horizon and when pointing away', () => {
    assert.equal(rayToSurface(rayTo(v(0, 1, 0), v(0, 0.99, -1)), v(0, 0, 0), UP, target), null);
    assert.equal(rayToSurface(rayTo(v(0, 1, 0), v(0, 2, -1)), v(0, 0, 0), UP, target), null);
  });
});

describe('twoHandChange', () => {
  const a = v(-0.2, 1, -0.4);
  const b = v(0.2, 1, -0.4);
  it('is neutral while the hands hold still or move together', () => {
    const { scale, yaw } = twoHandChange(a, b, a.clone().add(v(0.1, 0.2, 0.3)), b.clone().add(v(0.1, 0.2, 0.3)), UP);
    near(scale, 1);
    near(yaw, 0);
  });
  it('scales with the distance between the hands', () => {
    near(twoHandChange(a, b, v(-0.4, 1, -0.4), v(0.4, 1, -0.4), UP).scale, 2);
  });
  it('turns the way the hands turn, matching a rotation around the normal', () => {
    for (const angle of [0.6, -0.6]) {
      const turn = new Quaternion().setFromAxisAngle(UP, angle);
      near(twoHandChange(a, b, a.clone().applyQuaternion(turn), b.clone().applyQuaternion(turn), UP).yaw, angle);
    }
  });
  it('works around the normal of a wall', () => {
    const wall = v(0, 0, 1);
    const turn = new Quaternion().setFromAxisAngle(wall, 0.4);
    near(twoHandChange(a, b, a.clone().applyQuaternion(turn), b.clone().applyQuaternion(turn), wall).yaw, 0.4);
  });
  it('does not spin when one hand is above the other', () => {
    assert.equal(twoHandChange(v(0, 1, 0), v(0, 1.4, 0), v(0, 1, 0), v(0.3, 1.2, 0), UP).yaw, 0);
  });
  it('stays finite when the hands start together', () => {
    const { scale, yaw } = twoHandChange(a, a, a, b, UP);
    assert.ok(Number.isFinite(scale) && Number.isFinite(yaw));
  });
});

describe('headingOf', () => {
  it('reads the turn around Y and ignores tilt', () => {
    near(headingOf(new Quaternion()), 0);
    near(headingOf(new Quaternion().setFromEuler(new Euler(-0.5, 0.8, 0, 'YXZ'))), 0.8);
  });
  it('has no answer straight down', () => {
    assert.equal(headingOf(new Quaternion().setFromEuler(new Euler(-Math.PI / 2, 0, 0))), null);
  });
});

describe('PanelFollower', () => {
  const turned = (yaw, pitch = 0) => new Quaternion().setFromEuler(new Euler(pitch, yaw, 0, 'YXZ'));
  const head = v(0, 1.6, 0);
  const settle = (panel, position, quaternion, held) => {
    for (let i = 0; i < 200; i++) panel.update(position, quaternion, 1 / 72, held);
    return panel.position.clone();
  };

  it('starts in view: ahead, to the left, below eye level', () => {
    const p = new PanelFollower().update(head, turned(0), 0);
    assert.ok(p.x < 0 && p.z < 0 && p.y < head.y);
  });
  it('stays put for a glance and follows a real turn', () => {
    const panel = new PanelFollower();
    const start = panel.update(head, turned(0), 0).clone();
    nearVec(settle(panel, head, turned(0.4)), start);
    nearVec(settle(panel, head, turned(0, -Math.PI / 2)), start);
    nearVec(settle(panel, head, turned(Math.PI / 2)), v(start.z, start.y, -start.x), 1e-3); // a quarter turn to the left
  });
  it('follows somebody who walks away, unless it is being pointed at', () => {
    const panel = new PanelFollower();
    const start = panel.update(head, turned(0), 0).clone();
    const away = v(0, 1.6, -2);
    nearVec(settle(panel, away, turned(0), true), start);
    nearVec(settle(panel, away, turned(0)), start.clone().add(v(0, 0, -2)), 1e-3);
  });
  it('does not take the long way round behind the wearer', () => {
    const panel = new PanelFollower();
    const start = panel.update(head, turned(Math.PI - 0.1), 0).clone();
    nearVec(settle(panel, head, turned(-Math.PI + 0.1)), start); // 0.2 rad apart, across ±π
  });
});

describe('surface orientation', () => {
  it('lays the shadow plane on floors and walls', () => {
    const wall = new Quaternion().setFromUnitVectors(UP, v(0, 0, 1));
    for (const [pose, normal] of [
      [new Quaternion(), UP],
      [wall, v(0, 0, 1)],
    ]) {
      nearVec(surfaceNormal(pose, new Vector3()), normal);
      nearVec(v(0, 0, 1).applyQuaternion(layOnSurface(pose, new Quaternion())), normal); // a plane faces +Z
    }
  });
});

describe('panel controls', () => {
  const [W, H] = [800, 330];
  const single = [['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => ({ id, label: id }))];
  const several = [
    [
      { id: 'p1', label: '1' },
      { id: 'p2', label: '2' },
    ],
    [
      { label: 'Light 100%', weight: 2 },
      { id: 'down', label: '-' },
      { id: 'up', label: '+' },
    ],
    [{ id: 'back', label: 'Back' }],
  ];

  it('lays them out inside the panel without overlaps, below the status line', () => {
    for (const rows of [single, several]) {
      const rects = layoutRows(rows, W, H);
      assert.equal(rects.length, rows.flat().length);
      for (const [i, r] of rects.entries()) {
        assert.ok(r.x >= 0 && r.x + r.w <= W + 1e-9 && r.y >= 60 && r.y + r.h <= H, JSON.stringify(r));
        for (const q of rects.slice(i + 1)) assert.ok(q.x >= r.x + r.w || q.y >= r.y + r.h, 'controls overlap');
      }
    }
  });
  it('shares a row by weight', () => {
    const [, , label, down] = layoutRows(several, W, H);
    near(label.w, down.w * 2, 1e-9);
  });
  it('finds the button under a point, but not a label', () => {
    for (const r of layoutRows(several, W, H)) assert.equal(buttonAt([r], r.x + r.w / 2, r.y + r.h / 2), r.id ?? null);
    assert.equal(buttonAt(layoutRows(single, W, H), 400, 5), null);
  });
});
