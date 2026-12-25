// Geometry behind the AR controls: what a controller or hand ray points at, how
// far a drag or a two-handed gesture moves the model, where the panel floats.
// Pure maths on three's vector types — no DOM, renderer or WebXR access, so the
// Node test-suite can run it.
import { Box3, Matrix4, Plane, Quaternion, Ray, Vector3 } from 'three';
import { clamp } from './utils.js';

/**
 * Clip distances (metres) for an AR session. The desktop ones follow the model's
 * size, which in AR would hide a shrunken building at arm's length and a tiny
 * part across the room; here only a very large model moves the far plane.
 */
export function arClipPlanes(worldRadius) {
  const far = Math.max(200, worldRadius * 8);
  return { near: clamp(far / 6500, 0.03, 0.1), far };
}

const _box = new Box3();
const _inverse = new Matrix4();
const _localRay = new Ray();
const _hit = new Vector3();

/**
 * Distance along `ray` to a model's bounding box, or null if it misses.
 * The box stands on the origin of `matrixWorld` (centred on X and Z) and is
 * `size` large before the matrix is applied. Boxes thinner than `minSize` metres
 * are thickened so small models can still be picked. A ray that starts inside
 * the box misses: someone standing in a building is not pointing at it.
 */
export function rayToModel(ray, matrixWorld, size, minSize = 0.06) {
  const scale = matrixWorld.getMaxScaleOnAxis();
  if (!(scale > 0)) return null;
  const min = minSize / scale;
  const w = Math.max(size.x, min) / 2;
  const d = Math.max(size.z, min) / 2;
  const h = Math.max(size.y, min);
  _box.min.set(-w, 0, -d);
  _box.max.set(w, h, d);
  _localRay.copy(ray).applyMatrix4(_inverse.copy(matrixWorld).invert());
  if (_box.containsPoint(_localRay.origin) || !_localRay.intersectBox(_box, _hit)) return null;
  return _hit.applyMatrix4(matrixWorld).distanceTo(ray.origin);
}

const _plane = new Plane();

/**
 * Where `ray` meets the surface through `point`, written to `target`; null when
 * it does not within `maxDistance` (near the horizon the hit runs off to infinity).
 */
export function rayToSurface(ray, point, normal, target, maxDistance = 15) {
  _plane.setFromNormalAndCoplanarPoint(normal, point);
  if (!ray.intersectPlane(_plane, target)) return null;
  return target.distanceTo(ray.origin) <= maxDistance ? target : null;
}

const _before = new Vector3();
const _after = new Vector3();
const _cross = new Vector3();

/**
 * Two-handed gesture: how the segment between the hands changed since it began.
 * `scale` is the ratio of its lengths, `yaw` its turn around `normal` in radians.
 */
export function twoHandChange(fromA, fromB, toA, toB, normal) {
  _before.subVectors(fromB, fromA);
  _after.subVectors(toB, toA);
  const scale = _after.length() / Math.max(_before.length(), 0.01);
  _before.projectOnPlane(normal);
  _after.projectOnPlane(normal);
  // Hands held above each other have no direction on the surface to turn.
  if (_before.length() < 0.02 || _after.length() < 0.02) return { scale, yaw: 0 };
  return { scale, yaw: Math.atan2(normal.dot(_cross.crossVectors(_before, _after)), _before.dot(_after)) };
}

const _forward = new Vector3();
const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));

/**
 * Heading of a pose around the world's Y axis (0 = facing -Z), or null while it
 * looks almost straight up or down, where a heading means nothing.
 */
export function headingOf(quaternion) {
  _forward.set(0, 0, -1).applyQuaternion(quaternion);
  return Math.hypot(_forward.x, _forward.z) < 0.25 ? null : Math.atan2(-_forward.x, -_forward.z);
}

// The panel floats to the left of the view and below eye level, where it covers
// neither the model nor the spot being pointed at.
const PANEL_DISTANCE = 0.85;
const PANEL_SIDE = 0.5; // radians
const PANEL_DROP = 0.25;
// It stays put until the wearer turns or walks this far, so it can be aimed at.
const PANEL_TURN = 0.7; // radians
const PANEL_WALK = 0.5;

/** Follows the wearer lazily: `update()` moves `position` towards the current spot. */
export class PanelFollower {
  position = new Vector3();
  #home = new Vector3(); // head position the panel was last placed for
  #heading = 0;
  #goal = new Vector3();
  #settled = false;

  /** Place the panel afresh on the next update. */
  reset() {
    this.#settled = false;
  }

  /** `held` keeps the panel where it is (somebody is pointing at it). */
  update(headPosition, headQuaternion, dt, held = false) {
    const heading = headingOf(headQuaternion);
    if (!this.#settled) {
      this.#aim(headPosition, heading ?? 0);
      this.position.copy(this.#goal);
      this.#settled = true;
      return this.position;
    }
    if (held) return this.position;
    const turned = heading !== null && Math.abs(wrapAngle(heading - this.#heading)) > PANEL_TURN;
    if (turned || headPosition.distanceTo(this.#home) > PANEL_WALK) this.#aim(headPosition, heading ?? this.#heading);
    return this.position.lerp(this.#goal, 1 - Math.exp(-6 * dt));
  }

  #aim(headPosition, heading) {
    this.#home.copy(headPosition);
    this.#heading = heading;
    const angle = heading + PANEL_SIDE;
    this.#goal.set(-Math.sin(angle) * PANEL_DISTANCE, -PANEL_DROP, -Math.cos(angle) * PANEL_DISTANCE).add(headPosition);
  }
}

const _up = new Vector3(0, 1, 0);
const _flat = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -Math.PI / 2);

/** Unit normal of the surface a hit-test pose lies on (the pose's Y axis). */
export const surfaceNormal = (quaternion, target) => target.copy(_up).applyQuaternion(quaternion);

/** Orientation that lays an XY plane flat on that surface. */
export const layOnSurface = (quaternion, target) => target.copy(quaternion).multiply(_flat);
