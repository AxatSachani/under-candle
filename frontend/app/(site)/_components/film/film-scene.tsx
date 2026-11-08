"use client";

import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { ROW, footprintCandles, rng } from "../sample-data";
import type { FilmBus } from "./film-bus";
import { CITY, CITY_D, CITY_W, buildCityBook, cameraAt, cameraKeys, cityPath, cityX, cityZ, phases, type CameraKey } from "./film-math";
import { buildAtlas, monoFamily, type Atlas } from "./label-atlas";
import { formatUsd, priceAt, stepGame, type Wall } from "./market-game";
import { thump, tick } from "./tape-audio";

/*
 * One continuous scene for the whole homepage film. World layout:
 *   y ≈ 0      the hero candle (the game) and, after the burst, the footprint grid
 *   y = -7     the liquidity city: time along x, price along z, resting size as tower height
 * The camera flies between them on scroll (see film-math.ts).
 */

const WALL_LEN = 5.6;
const WALL_END = 0.6; // walls run from just past the candle back into the past (left)
const FP_COLS = 7;
const FP_ROW_H = 0.3;
const FP_CELL: [number, number] = [1.55, 0.26];
const FP_GAP = 1.86;

const HEAT_GLSL = /* glsl */ `
  vec3 heat(float t) {
    vec3 c0 = vec3(0.02, 0.035, 0.08);
    vec3 c1 = vec3(0.05, 0.17, 0.42);
    vec3 c2 = vec3(0.13, 0.62, 0.96);
    vec3 c3 = vec3(0.97, 0.77, 0.26);
    vec3 c4 = vec3(1.0, 0.97, 0.88);
    if (t < 0.3) return mix(c0, c1, t / 0.3);
    if (t < 0.58) return mix(c1, c2, (t - 0.3) / 0.28);
    if (t < 0.82) return mix(c2, c3, (t - 0.58) / 0.24);
    return mix(c3, c4, (t - 0.82) / 0.18);
  }
  vec3 thermal(float t) {
    vec3 c0 = vec3(0.02, 0.0, 0.05);
    vec3 c1 = vec3(0.32, 0.05, 0.46);
    vec3 c2 = vec3(0.86, 0.24, 0.2);
    vec3 c3 = vec3(1.0, 0.72, 0.12);
    vec3 c4 = vec3(1.0, 0.98, 0.84);
    if (t < 0.3) return mix(c0, c1, t / 0.3);
    if (t < 0.58) return mix(c1, c2, (t - 0.3) / 0.28);
    if (t < 0.82) return mix(c2, c3, (t - 0.58) / 0.24);
    return mix(c3, c4, (t - 0.82) / 0.18);
  }
  vec3 bidAsk(float t, float side) {
    vec3 base = vec3(0.02, 0.035, 0.07);
    vec3 hue = side > 0.0 ? vec3(1.0, 0.33, 0.42) : vec3(0.18, 0.82, 1.0);
    return mix(base, hue, pow(t, 0.8)) + vec3(0.25) * smoothstep(0.85, 1.0, t);
  }
  vec3 walls(float t) {
    float wall = smoothstep(0.5, 0.62, t);
    return mix(vec3(0.03, 0.06, 0.13) + vec3(0.05, 0.12, 0.24) * t, vec3(1.0, 0.8, 0.3) * (0.7 + 0.5 * t), wall);
  }
  vec3 styled(float t, float side, float mode) {
    vec3 a = heat(t);
    vec3 b = thermal(t);
    vec3 c = bidAsk(t, side);
    vec3 d = walls(t);
    if (mode < 1.0) return mix(a, b, mode);
    if (mode < 2.0) return mix(b, c, mode - 1.0);
    return mix(c, d, mode - 2.0);
  }
`;

/* ------------------------------------------------------------------ city */

const cityVertex = /* glsl */ `
  attribute vec2 aCell;
  attribute float aLevel;
  attribute float aT;
  attribute float aSide;
  attribute float aDelay;
  uniform float uRise;
  uniform float uNow;
  uniform float uFlat;
  uniform float uHeight;
  uniform float uW;
  varying float vLevel;
  varying float vSide;
  varying float vY;
  varying float vEdge;
  void main() {
    float visible = step(aT, uNow);
    float rise = clamp(uRise * 1.7 - aDelay, 0.0, 1.0);
    rise = rise * rise * (3.0 - 2.0 * rise);
    float h = max(0.015, pow(aLevel, 1.55) * uHeight) * rise * mix(1.0, 0.012, uFlat);
    vec3 p = position;
    p.y *= h;
    p.xz *= uW * visible * step(0.001, rise);
    p.xz += aCell;
    vLevel = aLevel;
    vSide = aSide;
    vY = position.y;
    vEdge = smoothstep(0.5, 0.36, abs(aCell.x) / ${CITY_W.toFixed(2)}) * smoothstep(0.5, 0.34, abs(aCell.y) / ${CITY_D.toFixed(2)});
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`;

const cityFragment = /* glsl */ `
  uniform float uMode;
  uniform float uFlat;
  varying float vLevel;
  varying float vSide;
  varying float vY;
  varying float vEdge;
  ${HEAT_GLSL}
  void main() {
    // Lifted low end so the ordinary book reads; capped below white so walls read gold.
    float level = min(0.12 + 0.88 * pow(vLevel, 0.8), 0.86);
    vec3 color = styled(level, vSide, uMode);
    // Sides darker than tops. Flattened, everything reads like the 2D map.
    float shade = mix(0.55 + 0.45 * vY, 1.0, uFlat);
    color *= shade * (0.85 + 0.3 * vLevel);
    color *= mix(0.25, 1.0, vEdge);
    gl_FragColor = vec4(color, 1.0);
  }
`;

const floorVertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const floorFragment = /* glsl */ `
  uniform float uOpacity;
  uniform float uNowU;
  varying vec2 vUv;
  void main() {
    vec2 grid = abs(fract(vUv * vec2(36.0, 20.0)) - 0.5);
    float line = 1.0 - smoothstep(0.0, 0.04, min(grid.x, grid.y));
    float edge = smoothstep(0.0, 0.12, vUv.x) * smoothstep(1.0, 0.88, vUv.x) * smoothstep(0.0, 0.15, vUv.y) * smoothstep(1.0, 0.85, vUv.y);
    // The "now" line sweeping across the floor.
    float now = (1.0 - smoothstep(0.0, 0.004, abs(vUv.x - uNowU))) * step(uNowU, 0.995);
    vec3 color = vec3(0.2, 0.5, 0.9) * line * 0.22 + vec3(0.6, 0.9, 1.0) * now * 0.8;
    gl_FragColor = vec4(color, (line * 0.25 + now * 0.8) * edge * uOpacity);
  }
`;

/* ---------------------------------------------------------------- ribbon */

const ribbonVertex = /* glsl */ `
  varying float vX;
  void main() {
    vX = position.x;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const ribbonFragment = /* glsl */ `
  uniform float uNowX;
  uniform float uOpacity;
  varying float vX;
  void main() {
    if (vX > uNowX) discard;
    float head = smoothstep(uNowX - 2.5, uNowX, vX);
    vec3 color = mix(vec3(0.6, 0.85, 1.0), vec3(1.0), head);
    gl_FragColor = vec4(color, (0.55 + 0.45 * head) * uOpacity);
  }
`;

/* ------------------------------------------------------------------ walls */

const wallVertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/** A resting wall as a neon line: bright core, soft halo, fading out into the past (left). */
const wallFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  uniform float uShare;
  varying vec2 vUv;
  void main() {
    float y = (vUv.y - 0.5) * 2.0;
    float core = exp(-pow(y / (0.07 + 0.09 * uShare), 2.0));
    float halo = exp(-pow(y / 0.55, 2.0)) * 0.32;
    float fade = smoothstep(0.0, 0.75, vUv.x) * smoothstep(1.0, 0.97, vUv.x);
    vec3 color = mix(uColor, vec3(1.0), core * 0.45);
    gl_FragColor = vec4(color, (core + halo) * fade * uOpacity);
  }
`;

/* ------------------------------------------------------- footprint cells */

const cellVertex = /* glsl */ `
  attribute vec3 aTo;
  attribute vec3 aSeed;
  attribute float aOrigin;
  attribute float aDelay;
  attribute vec4 aUv;
  attribute vec2 aSize;
  attribute vec3 aText;
  attribute vec4 aBg;
  attribute float aPoc;
  uniform float uT;
  uniform float uDrop;
  uniform vec2 uCandle;
  varying vec2 vUv;
  varying vec3 vText;
  varying vec4 vBg;
  varying float vPoc;
  varying float vT;
  void main() {
    float t = clamp((uT - aDelay) / 0.55, 0.0, 1.0);
    t = t * t * (3.0 - 2.0 * t);
    vec3 fromCandle = vec3(mix(-0.3, 0.3, aSeed.x), mix(uCandle.x, uCandle.y, aSeed.y), mix(-0.3, 0.3, aSeed.z));
    vec3 fromSpace = aTo + vec3(aSeed.x * 10.0 - 5.0, aSeed.y * 6.0 - 3.0, -20.0 - aSeed.z * 14.0);
    vec3 from = aOrigin < 0.5 ? fromCandle : fromSpace;
    vec3 base = mix(from, aTo, t);
    base.z += sin(t * 3.14159) * (1.2 + aSeed.z * 1.5);
    // Falling into the city: staggered, accelerating.
    float drop = clamp(uDrop * 1.6 - aSeed.x * 0.6, 0.0, 1.0);
    base.y -= drop * drop * 7.5;
    base.z += drop * (aSeed.y - 0.5) * 3.0;
    vec3 p = vec3(position.xy * aSize * mix(0.35, 1.0, t), 0.0);
    float angle = (1.0 - t) * (aSeed.y * 9.0 - 4.5) + drop * (aSeed.z * 4.0 - 2.0);
    p.xz = mat2(cos(angle), -sin(angle), sin(angle), cos(angle)) * p.xz;
    vUv = aUv.xy + uv * aUv.zw;
    vText = aText;
    vBg = aBg;
    vPoc = aPoc;
    vT = t * (1.0 - drop);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(base + p, 1.0);
  }
`;

const cellFragment = /* glsl */ `
  uniform sampler2D uAtlas;
  uniform float uOpacity;
  varying vec2 vUv;
  varying vec3 vText;
  varying vec4 vBg;
  varying float vPoc;
  varying float vT;
  void main() {
    float glyph = texture2D(uAtlas, vUv).a;
    vec3 color = vBg.rgb * vBg.a + vText * glyph;
    float alpha = max(vBg.a, glyph);
    if (vPoc > 0.5) {
      color = mix(color, vec3(1.0, 0.8, 0.3), 0.12);
    }
    gl_FragColor = vec4(color, alpha * uOpacity * smoothstep(0.0, 0.25, vT));
  }
`;

/* ----------------------------------------------------------------- points */

const pointsVertex = /* glsl */ `
  attribute vec3 aDir;
  attribute vec3 aColor;
  attribute float aDelay;
  attribute float aSize;
  uniform float uClock;
  uniform float uGravity;
  uniform float uSpread;
  uniform float uScale;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float age = clamp((uClock - aDelay) / (1.0 - aDelay * 0.5), 0.0, 1.0);
    vec3 p = position + aDir * (1.0 - exp(-age * 3.5)) * uSpread;
    p.y -= uGravity * age * age;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    float alive = step(0.0001, uClock - aDelay) * step(age, 0.999);
    vAlpha = alive * pow(1.0 - age, 1.6);
    vColor = aColor;
    gl_PointSize = aSize * uScale / -mv.z;
  }
`;

const sparkVertex = /* glsl */ `
  attribute vec3 aColor;
  attribute float aLife;
  attribute float aSize;
  uniform float uScale;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    vAlpha = clamp(aLife, 0.0, 1.0);
    vColor = aColor;
    gl_PointSize = aSize * uScale / -mv.z * step(0.001, aLife);
  }
`;

const pointsFragment = /* glsl */ `
  uniform float uOpacity;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float d = length(c);
    float a = smoothstep(0.5, 0.0, d);
    gl_FragColor = vec4(vColor * (0.6 + a), a * vAlpha * uOpacity);
  }
`;

/* ---------------------------------------------------------------- helpers */

const GREEN = new THREE.Color("#22e39b");
const RED = new THREE.Color("#ff5c70");
const GOLD = new THREE.Color("#f5c542");
const CYAN = new THREE.Color("#3ad6ff");

function heatThree(value: number): THREE.Color {
  const stops: [number, [number, number, number]][] = [[0, [0.02, 0.035, 0.08]], [0.3, [0.05, 0.17, 0.42]], [0.58, [0.13, 0.62, 0.96]], [0.82, [0.97, 0.77, 0.26]], [1, [1, 0.97, 0.88]]];
  for (let index = 1; index < stops.length; index += 1) {
    const [end, to] = stops[index];
    if (value <= end) {
      const [start, from] = stops[index - 1];
      const f = (value - start) / (end - start);
      return new THREE.Color(from[0] + (to[0] - from[0]) * f, from[1] + (to[1] - from[1]) * f, from[2] + (to[2] - from[2]) * f);
    }
  }
  return new THREE.Color(1, 0.97, 0.88);
}

const fmt = (value: number, digits = 1) => value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

/** Scroll-driven burst: positions and directions fixed up front, age driven by a uniform. */
function burstGeometry(count: number, seed: number, origin: (r: () => number) => THREE.Vector3, dir: (r: () => number, o: THREE.Vector3) => THREE.Vector3, color: (r: () => number) => THREE.Color, size: [number, number]) {
  const random = rng(seed);
  const positions = new Float32Array(count * 3);
  const dirs = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const delays = new Float32Array(count);
  const sizes = new Float32Array(count);
  for (let index = 0; index < count; index += 1) {
    const o = origin(random);
    const d = dir(random, o);
    const c = color(random);
    positions.set([o.x, o.y, o.z], index * 3);
    dirs.set([d.x, d.y, d.z], index * 3);
    colors.set([c.r, c.g, c.b], index * 3);
    delays[index] = random() * 0.25;
    sizes[index] = size[0] + Math.pow(random(), 2) * (size[1] - size[0]);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("aDir", new THREE.BufferAttribute(dirs, 3));
  geometry.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute("aDelay", new THREE.BufferAttribute(delays, 1));
  geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
  return geometry;
}

/* ------------------------------------------------------------------ scene */

function World({ bus }: { bus: FilmBus }) {
  const { camera, size, gl } = useThree();
  const portrait = size.width / size.height < 0.85;
  // Narrower desktop screens get shorter walls (trimmed from the left) so they stay clear of the copy.
  const wallScale = portrait ? 1 : Math.min(1, Math.max(0.55, (size.width / size.height - 0.6) / 1.2));
  const wallLen = WALL_LEN * wallScale;
  const book = useMemo(() => buildCityBook(), []);
  const sweepPos = useMemo(() => new THREE.Vector3(cityX(book.sweep.t), CITY.y, cityZ(book.sweep.row)), [book]);
  const holdPos = useMemo(() => new THREE.Vector3(cityX(book.hold.t), CITY.y, cityZ(book.hold.row)), [book]);
  const keys = useMemo<CameraKey[]>(
    () => cameraKeys({ candleY: 0, sweep: [sweepPos.x, sweepPos.y, sweepPos.z], hold: [holdPos.x, holdPos.y, holdPos.z], portrait }),
    [sweepPos, holdPos, portrait],
  );
  // Point sizes are authored as pixels at a distance of 9 units.
  const pixelScale = gl.getPixelRatio() * 9;

  /* game objects */
  const candleBody = useRef<THREE.Mesh>(null);
  const wick = useRef<THREE.Mesh>(null);
  const wallMeshes = useRef<(THREE.Mesh | null)[]>([]);
  const wallUniforms = useMemo(
    () => bus.game.walls.map((wall) => ({ uColor: { value: heatThree(0.66 + (wall.size / 480) * 0.32) }, uOpacity: { value: 0 }, uShare: { value: 1 } })),
    [bus.game],
  );

  /* sparks: CPU ring buffer for the game's real-time prints */
  const SPARKS = 900;
  const sparks = useMemo(() => {
    const geometry = new THREE.BufferGeometry();
    const position = new Float32Array(SPARKS * 3);
    geometry.setAttribute("position", new THREE.BufferAttribute(position, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute("aColor", new THREE.BufferAttribute(new Float32Array(SPARKS * 3), 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute("aLife", new THREE.BufferAttribute(new Float32Array(SPARKS), 1).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute("aSize", new THREE.BufferAttribute(new Float32Array(SPARKS), 1).setUsage(THREE.DynamicDrawUsage));
    return { geometry, velocity: new Float32Array(SPARKS * 3), decay: new Float32Array(SPARKS), cursor: 0 };
  }, []);
  const sparkUniforms = useMemo(() => ({ uScale: { value: pixelScale }, uOpacity: { value: 1 } }), [pixelScale]);

  const spawnSpark = (x: number, y: number, z: number, vx: number, vy: number, vz: number, color: THREE.Color, life: number, sizeValue: number) => {
    const index = sparks.cursor;
    sparks.cursor = (sparks.cursor + 1) % SPARKS;
    const position = sparks.geometry.attributes.position.array as Float32Array;
    const colors = sparks.geometry.attributes.aColor.array as Float32Array;
    const lives = sparks.geometry.attributes.aLife.array as Float32Array;
    const sizes = sparks.geometry.attributes.aSize.array as Float32Array;
    position.set([x, y, z], index * 3);
    sparks.velocity.set([vx, vy, vz], index * 3);
    colors.set([color.r, color.g, color.b], index * 3);
    lives[index] = 1;
    sizes[index] = sizeValue;
    sparks.decay[index] = 1 / life;
  };

  /* candle explosion (scroll-scrubbed) */
  const candleBurst = useMemo(
    () =>
      burstGeometry(
        1100,
        31,
        (r) => new THREE.Vector3((r() - 0.5) * 0.62, (r() - 0.5) * 2, (r() - 0.5) * 0.62),
        (r) => new THREE.Vector3(r() - 0.5, r() - 0.5, r() * 0.6 - 0.1).normalize().multiplyScalar(0.6 + r() * 1.4),
        (r) => (r() > 0.5 ? GREEN : r() > 0.4 ? GOLD : CYAN),
        [10, 34],
      ),
    [],
  );
  const candleBurstUniforms = useMemo(() => ({ uClock: { value: 0 }, uGravity: { value: 0 }, uSpread: { value: 5 }, uScale: { value: pixelScale }, uOpacity: { value: 1 } }), [pixelScale]);
  const candleBurstRef = useRef<THREE.Points>(null);

  /* sweep explosion (driven by city time) */
  const sweepBurst = useMemo(
    () =>
      burstGeometry(
        700,
        47,
        (r) => new THREE.Vector3(cityX(book.sweep.t) + (r() - 0.2) * 1.4, r() * CITY.height * 0.9, cityZ(book.sweep.row) + (r() - 0.5) * 0.3),
        (r) => new THREE.Vector3((r() - 0.3) * 1.2, 0.6 + r() * 1.4, (r() - 0.5) * 1.4).normalize().multiplyScalar(0.5 + r()),
        (r) => (r() > 0.35 ? GOLD : new THREE.Color(1, 0.97, 0.88)),
        [12, 40],
      ),
    [book],
  );
  const sweepBurstUniforms = useMemo(() => ({ uClock: { value: 0 }, uGravity: { value: 3.2 }, uSpread: { value: 3.4 }, uScale: { value: pixelScale }, uOpacity: { value: 1 } }), [pixelScale]);

  /* city */
  const city = useMemo(() => {
    const box = new THREE.BoxGeometry(1, 1, 1);
    box.translate(0, 0.5, 0);
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.index = box.index;
    geometry.setAttribute("position", box.attributes.position);
    const count = CITY.nx * CITY.nz;
    const cell = new Float32Array(count * 2);
    const level = new Float32Array(count);
    const time = new Float32Array(count);
    const side = new Float32Array(count);
    const delay = new Float32Array(count);
    for (let ix = 0; ix < CITY.nx; ix += 1) {
      for (let iz = 0; iz < CITY.nz; iz += 1) {
        const index = ix * CITY.nz + iz;
        const t = (ix + 0.5) / CITY.nx;
        const row = (iz + 0.5) * 2 - CITY.nz;
        cell.set([cityX(t), cityZ(row)], index * 2);
        level[index] = book.levels[index];
        time[index] = t;
        side[index] = book.sides[index];
        delay[index] = Math.hypot(ix / CITY.nx - 0.5, iz / CITY.nz - 0.5) * 1.1;
      }
    }
    geometry.setAttribute("aCell", new THREE.InstancedBufferAttribute(cell, 2));
    geometry.setAttribute("aLevel", new THREE.InstancedBufferAttribute(level, 1));
    geometry.setAttribute("aT", new THREE.InstancedBufferAttribute(time, 1));
    geometry.setAttribute("aSide", new THREE.InstancedBufferAttribute(side, 1));
    geometry.setAttribute("aDelay", new THREE.InstancedBufferAttribute(delay, 1));
    geometry.instanceCount = count;
    return geometry;
  }, [book]);
  const cityUniforms = useMemo(() => ({ uRise: { value: 0 }, uNow: { value: 0 }, uFlat: { value: 0 }, uMode: { value: 0 }, uHeight: { value: CITY.height }, uW: { value: CITY.cell * 0.82 } }), []);
  const floorUniforms = useMemo(() => ({ uOpacity: { value: 0 }, uNowU: { value: 0 } }), []);
  const cityGroup = useRef<THREE.Group>(null);

  /* ribbon */
  const ribbonGeometry = useMemo(() => {
    const points: THREE.Vector3[] = [];
    for (let step = 0; step <= 400; step += 1) {
      const t = step / 400;
      points.push(new THREE.Vector3(cityX(t), 0.09, cityZ(cityPath(t))));
    }
    return new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points), 900, 0.045, 6, false);
  }, []);
  const ribbonUniforms = useMemo(() => ({ uNowX: { value: -100 }, uOpacity: { value: 0 } }), []);
  const ribbonHead = useRef<THREE.Mesh>(null);

  /* absorption: orbs that crash into the held wall, plus shockwave rings */
  const orbs = useMemo(() => {
    const random = rng(77);
    return Array.from({ length: 8 }, (_, index) => {
      const t = book.hold.t - 0.05 + index * 0.0075;
      return { t, x: cityX(t), z: cityZ(Math.min(cityPath(t) + 0.8, book.hold.row - 0.6)), size: 0.1 + random() * 0.17 };
    });
  }, [book]);
  const orbMesh = useRef<THREE.InstancedMesh>(null);
  const rings = useRef<(THREE.Mesh | null)[]>([]);
  const dummy = useMemo(() => new THREE.Object3D(), []);

  /* footprint cells (built once the mono font is ready) */
  const [cells, setCells] = useState<{ geometry: THREE.InstancedBufferGeometry; atlas: Atlas; callouts: Record<string, THREE.Vector3> } | null>(null);
  const cellUniforms = useMemo(() => ({ uAtlas: { value: null as THREE.Texture | null }, uT: { value: 0 }, uDrop: { value: 0 }, uCandle: { value: new THREE.Vector2(-0.5, 0.5) }, uOpacity: { value: 1 } }), []);

  useEffect(() => {
    let cancelled = false;
    monoFamily().then((family) => {
      if (cancelled) return;
      const candles = footprintCandles(FP_COLS, 5);
      const all = candles.flatMap((candle) => candle.rows.map((row) => row.price));
      const mid = (Math.max(...all) + Math.min(...all)) / 2;
      const yOf = (price: number) => ((price - mid) / ROW) * FP_ROW_H;
      const fmtVol = (value: number) => (value >= 100 ? value.toFixed(0) : value.toFixed(1));
      const labels = candles.flatMap((candle) => candle.rows.map((row) => `${fmtVol(row.bid)} × ${fmtVol(row.ask)}`));
      const atlas = buildAtlas(labels, family);
      const items: { to: THREE.Vector3; origin: number; uv: number[]; size: number[]; text: THREE.Color; bg: number[]; poc: number }[] = [];
      const callouts: Record<string, THREE.Vector3> = {};
      candles.forEach((candle, column) => {
        const x = (column - (FP_COLS - 1) / 2) * FP_GAP;
        const centre = column === (FP_COLS - 1) / 2;
        candle.rows.forEach((row) => {
          const label = `${fmtVol(row.bid)} × ${fmtVol(row.ask)}`;
          const total = row.bid + row.ask;
          const lean = (row.ask - row.bid) / Math.max(1, total);
          const tint = lean >= 0 ? GREEN : RED;
          const strength = 0.12 + Math.min(1, Math.abs(lean) * 1.4) * 0.38;
          const text = row.imbalance === "ask" ? new THREE.Color(0.45, 1, 0.75) : row.imbalance === "bid" ? new THREE.Color(1, 0.55, 0.6) : new THREE.Color(0.86, 0.91, 0.98);
          const bg = row.poc ? [GOLD.r * 0.9, GOLD.g * 0.75, GOLD.b * 0.3, 0.55] : [tint.r * 0.55, tint.g * 0.55, tint.b * 0.55, strength];
          const to = new THREE.Vector3(x + 0.08, yOf(row.price), 0);
          items.push({ to, origin: centre ? 0 : 1, uv: atlas.rect(label), size: FP_CELL, text, bg, poc: row.poc ? 1 : 0 });
          if (centre && row.poc) callouts.poc = to.clone().add(new THREE.Vector3(FP_CELL[0] / 2 + 0.05, 0, 0));
          if (column === FP_COLS - 2 && row.imbalance === "ask" && !callouts.imbalance) callouts.imbalance = to.clone().add(new THREE.Vector3(FP_CELL[0] / 2 + 0.05, 0, 0));
        });
        // The candle body beside the cells.
        const bodyTop = yOf(Math.max(candle.open, candle.close));
        const bodyBottom = yOf(Math.min(candle.open, candle.close));
        const up = candle.close >= candle.open;
        const color = up ? GREEN : RED;
        items.push({ to: new THREE.Vector3(x - FP_CELL[0] / 2 - 0.08, (bodyTop + bodyBottom) / 2, 0), origin: centre ? 0 : 1, uv: atlas.rect(""), size: [0.09, Math.max(FP_ROW_H, bodyTop - bodyBottom + FP_ROW_H)], text: color, bg: [color.r, color.g, color.b, 0.95], poc: 0 });
        const wickTop = yOf(candle.high);
        const wickBottom = yOf(candle.low);
        items.push({ to: new THREE.Vector3(x - FP_CELL[0] / 2 - 0.08, (wickTop + wickBottom) / 2, 0), origin: centre ? 0 : 1, uv: atlas.rect(""), size: [0.02, wickTop - wickBottom + FP_ROW_H], text: color, bg: [color.r, color.g, color.b, 0.6], poc: 0 });
      });

      const plane = new THREE.PlaneGeometry(1, 1);
      const geometry = new THREE.InstancedBufferGeometry();
      geometry.index = plane.index;
      geometry.setAttribute("position", plane.attributes.position);
      geometry.setAttribute("uv", plane.attributes.uv);
      const random = rng(13);
      const n = items.length;
      const attr = (width: number, fill: (index: number) => number[]) => {
        const array = new Float32Array(n * width);
        for (let index = 0; index < n; index += 1) array.set(fill(index), index * width);
        return new THREE.InstancedBufferAttribute(array, width);
      };
      geometry.setAttribute("aTo", attr(3, (index) => items[index].to.toArray()));
      geometry.setAttribute("aSeed", attr(3, () => [random(), random(), random()]));
      geometry.setAttribute("aOrigin", attr(1, (index) => [items[index].origin]));
      geometry.setAttribute("aDelay", attr(1, (index) => [items[index].origin === 0 ? random() * 0.2 : 0.15 + random() * 0.3]));
      geometry.setAttribute("aUv", attr(4, (index) => items[index].uv));
      geometry.setAttribute("aSize", attr(2, (index) => items[index].size));
      geometry.setAttribute("aText", attr(3, (index) => [items[index].text.r, items[index].text.g, items[index].text.b]));
      geometry.setAttribute("aBg", attr(4, (index) => items[index].bg));
      geometry.setAttribute("aPoc", attr(1, (index) => [items[index].poc]));
      geometry.instanceCount = n;
      cellUniforms.uAtlas.value = atlas.texture;
      setCells({ geometry, atlas, callouts });
    });
    return () => {
      cancelled = true;
    };
  }, [cellUniforms]);

  const ready = useRef(false);
  const projected = useMemo(() => new THREE.Vector3(), []);
  const raycaster = useMemo(() => new THREE.Raycaster(), []);
  const heroPlane = useMemo(() => new THREE.Plane(new THREE.Vector3(0, 0, 1), 0), []);
  const hit = useMemo(() => new THREE.Vector3(), []);
  const smoothP = useRef(0);
  const shake = useRef(0);
  const parallax = useRef({ x: 0, y: 0 });
  const lastText = useRef<Record<string, string>>({});
  const attractClock = useRef(0);

  const write = (key: string, element: HTMLElement | null, value: string) => {
    if (!element || lastText.current[key] === value) return;
    lastText.current[key] = value;
    element.textContent = value;
  };

  /** Pin a DOM element to a world position (hidden when behind the camera or faded out). */
  const pin = (element: HTMLElement | null | undefined, world: THREE.Vector3, opacity: number) => {
    if (!element) return;
    projected.copy(world).project(camera);
    const visible = opacity > 0.01 && projected.z < 1;
    element.style.opacity = visible ? String(opacity) : "0";
    if (!visible) return;
    const x = (projected.x * 0.5 + 0.5) * size.width;
    const y = (-projected.y * 0.5 + 0.5) * size.height;
    element.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
  };

  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.05);
    const target = bus.progress();
    smoothP.current += (target - smoothP.current) * (1 - Math.exp(-dt * 7));
    const p = smoothP.current;
    const ph = phases(p, book);
    const game = bus.game;

    /* --- the game (only while the hero is on screen) --- */
    if (ph.hero > 0.02) {
      const idle = performance.now() - bus.pointer.at > (bus.touch ? 6000 : 2600) || !bus.pointer.inside;
      let targetY: number;
      if (idle) {
        attractClock.current += dt;
        const t = attractClock.current;
        targetY = 2.3 * Math.sin(t * 0.55) + 0.7 * Math.sin(t * 1.7);
      } else {
        raycaster.setFromCamera(new THREE.Vector2(bus.pointer.x, bus.pointer.y), camera);
        targetY = raycaster.ray.intersectPlane(heroPlane, hit) ? hit.y : game.price;
      }
      const events = stepGame(game, targetY, dt);
      for (const event of events) {
        if (event.kind === "print") {
          const up = event.side === "buy";
          const count = event.eating ? 5 : 1;
          for (let k = 0; k < count; k += 1) {
            spawnSpark(
              (Math.random() - 0.5) * 0.5,
              event.y + (Math.random() - 0.5) * 0.08,
              (Math.random() - 0.5) * 0.4,
              -1.2 - Math.random() * 3.2,
              (up ? -1 : 1) * (0.3 + Math.random() * 1.6),
              (Math.random() - 0.5) * 1.8,
              up ? GREEN : RED,
              event.eating ? 0.55 + Math.random() * 0.4 : 0.8,
              event.eating ? 9 + Math.random() * 14 : 7,
            );
          }
          tick(event.side, event.size);
        } else if (event.kind === "break") {
          const wall = event.wall;
          for (let k = 0; k < 220; k += 1) {
            const x = WALL_END - Math.pow(Math.random(), 1.6) * wallLen * 0.75;
            spawnSpark(x, wall.y, (Math.random() - 0.5) * 0.5, (Math.random() - 0.5) * 2.4, (Math.random() - 0.5) * 3.2, (Math.random() - 0.2) * 3, Math.random() > 0.3 ? GOLD : new THREE.Color(1, 0.97, 0.88), 0.7 + Math.random() * 0.8, 10 + Math.random() * 22);
          }
          shake.current = 1;
          thump();
          bus.onBreak(wall, game);
        }
      }

      write("price", bus.els.price, fmt(priceAt(game.price)));
      write("delta", bus.els.delta, `${game.delta >= 0 ? "+" : "−"}${fmt(Math.abs(game.delta))} BTC`);
      write("swept", bus.els.swept, formatUsd(game.sweptUsd));
      write("walls", bus.els.walls, String(game.broken));
      write("mode", bus.els.mode, idle && !bus.played ? `Auto-play · ${bus.touch ? "tap" : "move"} to play` : idle ? "Auto-play" : "You are the price");
      if (bus.els.delta) bus.els.delta.dataset.side = game.delta >= 0 ? "buy" : "sell";
    }

    /* candle */
    const open = 0;
    const top = Math.max(open, game.price);
    const bottom = Math.min(open, game.price);
    const bodyH = Math.max(0.035, top - bottom);
    const up = game.price >= open;
    const candleOpacity = ph.candle;
    if (candleBody.current) {
      candleBody.current.visible = candleOpacity > 0.01;
      candleBody.current.scale.set(portrait ? 0.9 : 0.62, bodyH, portrait ? 0.9 : 0.62);
      candleBody.current.position.y = bottom + bodyH / 2;
      const material = candleBody.current.material as THREE.MeshBasicMaterial;
      material.color.copy(up ? GREEN : RED);
      material.opacity = 0.92 * candleOpacity;
    }
    if (wick.current) {
      const wickH = Math.max(0.02, game.high - game.low);
      wick.current.visible = candleOpacity > 0.01;
      wick.current.scale.set(0.045, wickH, 0.045);
      wick.current.position.y = game.low + wickH / 2;
      (wick.current.material as THREE.MeshBasicMaterial).opacity = 0.85 * candleOpacity;
    }
    cellUniforms.uCandle.value.set(game.low - 0.1, game.high + 0.1);

    /* walls */
    game.walls.forEach((wall: Wall, index) => {
      const mesh = wallMeshes.current[index];
      const share = wall.left / wall.size;
      const refill = Math.min(1, (game.time - wall.refilledAt) / 0.6);
      const visible = wall.brokenAt === null ? ph.hero * refill : 0;
      if (mesh) mesh.visible = visible > 0.01;
      wallUniforms[index].uOpacity.value = visible * (0.35 + 0.65 * share);
      wallUniforms[index].uShare.value = share;
      const tag = bus.els.wallTags[index];
      if (tag) {
        write(`wall${index}`, tag, `${wall.side === "ask" ? "Sell" : "Buy"} wall · ${Math.round(wall.left)} BTC · ${fmt(priceAt(wall.y), 0)}`);
        pin(tag, new THREE.Vector3(WALL_END - wallLen * 0.62, wall.y, 0), visible * (portrait ? 0 : 1));
      }
    });
    pin(bus.els.priceTag, new THREE.Vector3(0.48, game.price, 0), ph.hero);

    /* sparks */
    {
      const position = sparks.geometry.attributes.position.array as Float32Array;
      const lives = sparks.geometry.attributes.aLife.array as Float32Array;
      for (let index = 0; index < SPARKS; index += 1) {
        if (lives[index] <= 0) continue;
        lives[index] -= dt * sparks.decay[index];
        sparks.velocity[index * 3 + 1] -= 2.2 * dt;
        position[index * 3] += sparks.velocity[index * 3] * dt;
        position[index * 3 + 1] += sparks.velocity[index * 3 + 1] * dt;
        position[index * 3 + 2] += sparks.velocity[index * 3 + 2] * dt;
      }
      sparks.geometry.attributes.position.needsUpdate = true;
      sparks.geometry.attributes.aLife.needsUpdate = true;
      sparks.geometry.attributes.aColor.needsUpdate = true;
      sparks.geometry.attributes.aSize.needsUpdate = true;
      sparkUniforms.uOpacity.value = Math.max(ph.hero, ph.candle * 0.5);
    }

    /* candle burst + footprint */
    candleBurstUniforms.uClock.value = ph.burst;
    if (candleBurstRef.current) {
      candleBurstRef.current.position.y = (game.high + game.low) / 2;
      candleBurstRef.current.scale.set(1, Math.max(0.4, (game.high - game.low) / 2 + 0.3), 1);
    }
    cellUniforms.uT.value = ph.assemble;
    cellUniforms.uDrop.value = ph.drop;
    cellUniforms.uOpacity.value = ph.cells;
    if (cells) {
      const show = p > 0.24 && p < 0.39 ? Math.min(span01(p, 0.25, 0.28), 1 - span01(p, 0.36, 0.39)) : 0;
      pin(bus.els.callouts.poc, cells.callouts.poc ?? new THREE.Vector3(), show);
      pin(bus.els.callouts.imbalance, cells.callouts.imbalance ?? new THREE.Vector3(), show);
    }

    /* city */
    cityUniforms.uRise.value = ph.rise;
    cityUniforms.uNow.value = ph.now;
    cityUniforms.uMode.value = ph.mode;
    cityUniforms.uFlat.value = ph.flat;
    if (cityGroup.current) cityGroup.current.visible = p > 0.33;
    floorUniforms.uOpacity.value = ph.rise;
    floorUniforms.uNowU.value = ph.now;
    const nowX = cityX(ph.now);
    ribbonUniforms.uNowX.value = nowX;
    ribbonUniforms.uOpacity.value = ph.rise * (1 - ph.flat * 0.3);
    if (ribbonHead.current) {
      ribbonHead.current.position.set(nowX, 0.12, cityZ(cityPath(ph.now)));
      ribbonHead.current.visible = ph.rise > 0.05 && ph.now < 0.995;
    }
    sweepBurstUniforms.uClock.value = Math.max(0, (ph.now - book.sweep.t) * 9);
    if (orbMesh.current) {
      orbs.forEach((orb, index) => {
        const age = (ph.now - orb.t) * 40;
        const scale = age <= 0 ? 0 : orb.size * Math.min(1, age) * (1 - ph.flat);
        dummy.position.set(orb.x, 0.2 + orb.size, orb.z);
        dummy.scale.setScalar(scale);
        dummy.updateMatrix();
        orbMesh.current!.setMatrixAt(index, dummy.matrix);
      });
      orbMesh.current.instanceMatrix.needsUpdate = true;
    }
    rings.current.forEach((ring, index) => {
      if (!ring) return;
      const age = (ph.now - book.hold.t) * 7 - index * 0.35;
      const visible = age > 0 && age < 1;
      ring.visible = visible;
      if (!visible) return;
      ring.scale.setScalar(0.3 + age * 2.6);
      (ring.material as THREE.MeshBasicMaterial).opacity = (1 - age) * 0.9;
    });
    const cityLabel = (from: number) => Math.min(1, Math.max(0, (ph.now - from) * 30)) * (1 - span01(p, 0.73, 0.76));
    pin(bus.els.callouts.sweep, new THREE.Vector3(sweepPos.x, CITY.y + CITY.height * 0.95, sweepPos.z), cityLabel(book.sweep.t));
    pin(bus.els.callouts.hold, new THREE.Vector3(holdPos.x, CITY.y + CITY.height * 1.05, holdPos.z), cityLabel(book.hold.t));

    /* camera */
    keys[2].pos[1] = keys[2].look[1] = (game.high + game.low) / 2;
    const shot = cameraAt(p, keys);
    const pointer = bus.pointer.inside ? bus.pointer : { x: 0, y: 0 };
    parallax.current.x += (pointer.x - parallax.current.x) * (1 - Math.exp(-dt * 3));
    parallax.current.y += (pointer.y - parallax.current.y) * (1 - Math.exp(-dt * 3));
    shake.current = Math.max(0, shake.current - dt * 2.6);
    const jitter = shake.current * shake.current * 0.12;
    const sway = 0.35 * (1 - ph.flat);
    camera.position.set(
      shot.pos[0] + parallax.current.x * sway + (Math.random() - 0.5) * jitter,
      shot.pos[1] + parallax.current.y * sway * 0.5 + (Math.random() - 0.5) * jitter,
      shot.pos[2],
    );
    camera.lookAt(shot.look[0], shot.look[1], shot.look[2]);

    if (!ready.current && cells) {
      ready.current = true;
      bus.onReady();
    }
  });

  return (
    <>
      {/* hero: candle, walls, sparks */}
      <mesh ref={candleBody}>
        <boxGeometry args={[1, 1, 1]} />
        <meshBasicMaterial transparent toneMapped={false} />
      </mesh>
      <mesh ref={wick}>
        <boxGeometry args={[1, 1, 1]} />
        <meshBasicMaterial transparent color="#cfe6ff" toneMapped={false} />
      </mesh>
      {bus.game.walls.map((wall, index) => (
        <mesh key={wall.id} ref={(mesh) => void (wallMeshes.current[index] = mesh)} position={[WALL_END - wallLen / 2, wall.y, -0.05]} scale={[wallScale, 1, 1]}>
          <planeGeometry args={[WALL_LEN, 0.5]} />
          <shaderMaterial vertexShader={wallVertex} fragmentShader={wallFragment} uniforms={wallUniforms[index]} transparent depthWrite={false} blending={THREE.AdditiveBlending} />
        </mesh>
      ))}
      <points geometry={sparks.geometry} frustumCulled={false}>
        <shaderMaterial vertexShader={sparkVertex} fragmentShader={pointsFragment} uniforms={sparkUniforms} transparent depthWrite={false} blending={THREE.AdditiveBlending} />
      </points>
      <points ref={candleBurstRef} geometry={candleBurst} frustumCulled={false}>
        <shaderMaterial vertexShader={pointsVertex} fragmentShader={pointsFragment} uniforms={candleBurstUniforms} transparent depthWrite={false} blending={THREE.AdditiveBlending} />
      </points>

      {/* footprint */}
      {cells && (
        <mesh geometry={cells.geometry} frustumCulled={false}>
          <shaderMaterial vertexShader={cellVertex} fragmentShader={cellFragment} uniforms={cellUniforms} transparent depthWrite={false} side={THREE.DoubleSide} />
        </mesh>
      )}

      {/* the liquidity city */}
      <group ref={cityGroup} position={[0, CITY.y, 0]} visible={false}>
        <mesh geometry={city} frustumCulled={false}>
          <shaderMaterial vertexShader={cityVertex} fragmentShader={cityFragment} uniforms={cityUniforms} />
        </mesh>
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.01, 0]}>
          <planeGeometry args={[CITY_W * 1.15, CITY_D * 1.3]} />
          <shaderMaterial vertexShader={floorVertex} fragmentShader={floorFragment} uniforms={floorUniforms} transparent depthWrite={false} />
        </mesh>
        <mesh geometry={ribbonGeometry}>
          <shaderMaterial vertexShader={ribbonVertex} fragmentShader={ribbonFragment} uniforms={ribbonUniforms} transparent depthWrite={false} blending={THREE.AdditiveBlending} />
        </mesh>
        <mesh ref={ribbonHead}>
          <sphereGeometry args={[0.11, 20, 14]} />
          <meshBasicMaterial color="#ffffff" toneMapped={false} />
        </mesh>
        <points geometry={sweepBurst} frustumCulled={false}>
          <shaderMaterial vertexShader={pointsVertex} fragmentShader={pointsFragment} uniforms={sweepBurstUniforms} transparent depthWrite={false} blending={THREE.AdditiveBlending} />
        </points>
        <instancedMesh ref={orbMesh} args={[undefined, undefined, orbs.length]} frustumCulled={false}>
          <sphereGeometry args={[1, 22, 16]} />
          <meshBasicMaterial color="#22e39b" transparent opacity={0.92} toneMapped={false} />
        </instancedMesh>
        {[0, 1, 2].map((index) => (
          <mesh key={index} ref={(mesh) => void (rings.current[index] = mesh)} position={[holdPos.x, 0.25, holdPos.z]} rotation={[-Math.PI / 2, 0, 0]} visible={false}>
            <ringGeometry args={[0.92, 1, 64]} />
            <meshBasicMaterial color="#f5c542" transparent blending={THREE.AdditiveBlending} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
          </mesh>
        ))}
      </group>
    </>
  );
}

const span01 = (p: number, a: number, b: number) => Math.max(0, Math.min(1, (p - a) / (b - a)));

export function webglAvailable(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

export default function FilmScene({ bus, active }: { bus: FilmBus; active: boolean }) {
  return (
    <Canvas
      className="s-film-canvas"
      dpr={[1, 1.75]}
      frameloop={active ? "always" : "never"}
      camera={{ fov: 40, near: 0.1, far: 140, position: [-2.2, 0.2, 8.6] }}
      gl={{ antialias: true, alpha: true, powerPreference: "high-performance" }}
      aria-hidden="true"
    >
      <World bus={bus} />
    </Canvas>
  );
}

