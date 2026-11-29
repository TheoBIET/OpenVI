// The free-flying world view (three.js), loaded on first use: import this module with `import()`.
//
// The world is cut into square cells streamed around the camera: the nearest are asked for first (their models are
// exported by the backend the first time, then their manifest answers at once), the far ones are dropped. Every
// entity of the map also shows as a point, so the city stands in the distance before its cells arrive. Coordinates:
// glTF / three.js Y-up; RAGE world (x, y, z) is (x, z, -y) here.
import { convertFileSrc } from '@tauri-apps/api/core';
import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';

import { type Capturable, pictureOf } from './capture';
import { at, CELL, type Detail, type Shape, type ShapeKind } from './map';
import { type MapPoints, readLights, readRoads } from './mapScene';
import { type LoadedModel, loadGlb } from './scene';
import { type Weather, weatherAt } from './weather';

export type WorldStatus = {
  /** RAGE world position of the camera, metres. */
  x: number;
  y: number;
  z: number;
  /** Compass heading, degrees (0 north, 90 east). */
  heading: number;
  fps: number;
  /** Cells on screen, cells waiting, and the cell being fetched (null when idle). */
  loaded: number;
  waiting: number;
  fetching: string | null;
  error: string | null;
};

export type WorldHandle = {
  /** Hour of the day, 0 to 24: the sun, the sky, the light. */
  setTime: (hour: number) => void;
  setWater: (shown: boolean) => void;
  /** Flying speed, metres a second. */
  setSpeed: (speed: number) => void;
  /** How many rings of cells around the camera are loaded (1: 3×3, 2: 5×5…). */
  setDetail: (rings: number) => void;
  /** Moves the camera above RAGE `(x, y)`, looking north; or exactly where `view` says. */
  teleport: (x: number, y: number, view?: { z?: number; yaw?: number; pitch?: number }) => void;
  /** Where the camera is and looks. */
  view: () => { x: number; y: number; z: number; yaw: number; pitch: number };
  setMode: (mode: WorldMode) => void;
  /** One of the game's weathers; null is a plain clear sky. */
  setWeather: (weather: Weather | null) => void;
  /** Roads and paths (28 bytes a segment), lights (16 bytes each); null takes them away. */
  setRoads: (buffer: ArrayBuffer | null) => void;
  setLights: (buffer: ArrayBuffer | null) => void;
  /** The pieces of a kind, read around the camera by `load` (their GLB); null takes them away. */
  setShapes: (kind: ShapeKind, shapes: Shape[] | null, load: (shape: Shape) => Promise<string | null>) => void;
  /** Loads the stand-ins of what is far, after what is near. */
  setFar: (shown: boolean) => void;
  capturable: Capturable;
  dispose: () => void;
};

/** An entity under a click: its model and where it stands (RAGE space, metres). */
export type Picked = { name: string; x: number; y: number; z: number; distance: number; detail: Detail };

/** How the world is drawn: as it is, plain grey, or its triangles. */
export type WorldMode = 'lit' | 'clay' | 'wireframe';

/** How far from the camera pieces of collision and navigation mesh are read, and dropped, metres. */
const SHAPES_NEAR = 120;
const SHAPES_FAR = 260;

/** How far the box of `shape` is from RAGE `(x, y)`, on the ground. */
function awayFrom(shape: Shape, x: number, y: number): number {
  const dx = Math.max(shape.min[0] - x, 0, x - shape.max[0]);
  const dy = Math.max(shape.min[1] - y, 0, y - shape.max[1]);
  return Math.hypot(dx, dy);
}

/** A soft round spot, what a light looks like from afar. */
function softDisc(): THREE.Texture {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const context = canvas.getContext('2d');
  if (context) {
    const fade = context.createRadialGradient(32, 32, 0, 32, 32, 32);
    fade.addColorStop(0, 'rgba(255, 255, 255, 1)');
    fade.addColorStop(0.2, 'rgba(255, 255, 255, 0.7)');
    fade.addColorStop(1, 'rgba(255, 255, 255, 0)');
    context.fillStyle = fade;
    context.fillRect(0, 0, 64, 64);
  }
  return new THREE.CanvasTexture(canvas);
}

/** Smaller than this against its distance (some three pixels), a model is not drawn. */
const SEEN = 0.01;

/** RAGE points (x, y, z each) as three.js ones. */
function turned(positions: Float32Array, lift = 0): Float32Array {
  const out = new Float32Array(positions.length);
  for (let start = 0; start + 2 < positions.length; start += 3) {
    out[start] = at(positions, start);
    out[start + 1] = at(positions, start + 2) + lift;
    out[start + 2] = -at(positions, start + 1);
  }
  return out;
}

type AssemblyPart = { name: string; glb: string; matrix: number[] };

/** Cells by detail: their side, and how many rings of them around the camera. The stand-ins come after what is near. */
const FAR_CELLS: { detail: Detail; size: number; rings: number }[] = [
  { detail: 'low', size: 512, rings: 2 },
  { detail: 'far', size: 2048, rings: 2 },
];

type Extent = { min: THREE.Vector2; max: THREE.Vector2 };

/** Leaves out, in the vertex and fragment stages, what stands inside `extent` (its `origin`, in GLSL). */
function hideInside(shader: THREE.WebGLProgramParametersWithUniforms, extent: Extent, origin: string) {
  shader.uniforms['hideMin'] = { value: extent.min };
  shader.uniforms['hideMax'] = { value: extent.max };
  shader.vertexShader = shader.vertexShader
    .replace(
      'void main() {',
      ['uniform vec2 hideMin;', 'uniform vec2 hideMax;', 'varying float vHidden;', 'void main() {'].join('\n'),
    )
    .replace(
      '#include <begin_vertex>',
      [
        '#include <begin_vertex>',
        `vec3 hideOrigin = ${origin};`,
        'vHidden = step(hideMin.x, hideOrigin.x) * step(hideOrigin.x, hideMax.x)',
        '  * step(hideMin.y, hideOrigin.z) * step(hideOrigin.z, hideMax.y);',
      ].join('\n'),
    );
  shader.fragmentShader = shader.fragmentShader.replace(
    'void main() {',
    ['varying float vHidden;', 'void main() {', '  if (vHidden > 0.5) discard;'].join('\n'),
  );
}

function isPart(value: unknown): value is AssemblyPart {
  if (typeof value !== 'object' || value === null) return false;
  const glb: unknown = Reflect.get(value, 'glb');
  const matrix: unknown = Reflect.get(value, 'matrix');
  const name: unknown = Reflect.get(value, 'name');
  return typeof name === 'string' && typeof glb === 'string' && Array.isArray(matrix) && matrix.length === 16;
}

/** Largest side of a texture in the world view: a city block of full-size textures runs the GPU out of memory. */
const MAX_TEXTURE = 512;

/** Shrinks the textures of a loaded model to {@link MAX_TEXTURE}, before they reach the GPU. */
function shrink(model: LoadedModel): LoadedModel {
  const done = new Set<THREE.Texture>();
  model.scene.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    const own: unknown = object.material;
    const materials = Array.isArray(own) ? own : [own];
    for (const material of materials) {
      if (!(material instanceof THREE.Material)) continue;
      for (const value of Object.values(material)) {
        if (!(value instanceof THREE.Texture) || done.has(value)) continue;
        done.add(value);
        const image: unknown = value.image;
        if (!(image instanceof ImageBitmap || image instanceof HTMLImageElement)) continue;
        const scale = MAX_TEXTURE / Math.max(image.width, image.height);
        if (scale >= 1) continue;
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(image.width * scale));
        canvas.height = Math.max(1, Math.round(image.height * scale));
        canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
        if (image instanceof ImageBitmap) image.close();
        value.image = canvas;
        value.needsUpdate = true;
      }
    }
  });
  return model;
}

/** The ground height near RAGE `(x, y)`: the median height of the map's entities within 60 m, or 0. */
function groundNear(points: MapPoints, x: number, y: number): number {
  const heights: number[] = [];
  for (let index = 0; index < points.count; index++) {
    const dx = at(points.positions, index * 3) - x;
    const dy = at(points.positions, index * 3 + 1) - y;
    if (dx * dx + dy * dy < 3600) heights.push(at(points.positions, index * 3 + 2));
  }
  heights.sort((a, b) => a - b);
  return heights[Math.floor(heights.length / 2)] ?? 0;
}

/**
 * Flies over the world in `host`. `points` are the map's entities (the distant city); `loadCell` returns the manifest
 * of cell `(column, row)`; `onStatus` gets the HUD's data a few times a second.
 */
export function mountWorld(
  host: HTMLElement,
  points: MapPoints,
  loadCell: (column: number, row: number, size: number, detail: Detail) => Promise<string>,
  onStatus: (status: WorldStatus) => void,
  onPick: (picked: Picked | null) => void,
  start: { x: number; y: number },
): WorldHandle {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  host.appendChild(renderer.domElement);
  renderer.domElement.tabIndex = 0;
  // It takes the whole view: a ring around it says nothing.
  renderer.domElement.style.outline = 'none';

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(70, 1, 0.5, 30000);
  camera.rotation.order = 'YXZ';

  // Sky, sun and fog follow the hour.
  const sky = new Sky();
  sky.scale.setScalar(25000);
  scene.add(sky);
  const sun = new THREE.DirectionalLight(0xffffff, 2.5);
  scene.add(sun, sun.target);
  const ambient = new THREE.HemisphereLight(0xbfd8ff, 0x3a3328, 1.2);
  scene.add(ambient);
  const fog = new THREE.FogExp2(0xb8c8d8, 0.0003);
  scene.fog = fog;

  // The sea: a plane at sea level.
  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(60000, 60000),
    new THREE.MeshStandardMaterial({
      color: 0x1d5470,
      roughness: 0.25,
      metalness: 0.1,
      transparent: true,
      opacity: 0.88,
    }),
  );
  water.rotation.x = -Math.PI / 2;
  // Just under sea level: low ground near the shore stays dry.
  water.position.y = -0.6;
  scene.add(water);

  // Every entity as a point: the city in the distance.
  const cloud = new Float32Array(points.count * 3);
  const tints = new Float32Array(points.count * 3);
  const tint = new THREE.Color();
  for (let index = 0; index < points.count; index++) {
    const x = at(points.positions, index * 3);
    const y = at(points.positions, index * 3 + 1);
    const z = at(points.positions, index * 3 + 2);
    cloud.set([x, z, -y], index * 3);
    tint.setHSL(0.6 - Math.min(Math.max(z / 300, 0), 1) * 0.45, 0.25, 0.42);
    tints.set([tint.r, tint.g, tint.b], index * 3);
  }
  const cloudGeometry = new THREE.BufferGeometry();
  cloudGeometry.setAttribute('position', new THREE.BufferAttribute(cloud, 3));
  cloudGeometry.setAttribute('color', new THREE.BufferAttribute(tints, 3));
  const cloudMaterial = new THREE.PointsMaterial({ size: 1.6, vertexColors: true, sizeAttenuation: true });
  // Points inside the loaded cells are hidden: the real models stand there.
  const none = (): Extent => ({ min: new THREE.Vector2(1, 1), max: new THREE.Vector2(0, 0) });
  /** What each detail covers: what is coarser is hidden there. */
  const covered: Record<Detail, Extent> = { high: none(), low: none(), far: none() };
  /** The whole extent of the loaded cells, for the points. */
  const coveredByAny = none();
  cloudMaterial.onBeforeCompile = (shader) => {
    hideInside(shader, coveredByAny, 'position');
    // Close by, a point stays a point.
    shader.vertexShader = shader.vertexShader.replace(
      '#include <logdepthbuf_vertex>',
      `gl_PointSize = min(gl_PointSize, 4.0);
#include <logdepthbuf_vertex>`,
    );
  };
  const cloudPoints = new THREE.Points(cloudGeometry, cloudMaterial);
  scene.add(cloudPoints);

  /** Materials of the stand-ins: copies that leave out what a finer detail covers. */
  const standIns = new Map<string, THREE.Material>();
  function materialFor(material: THREE.Material, detail: Detail): THREE.Material {
    if (detail === 'high') return material;
    const key = `${detail}:${material.uuid}`;
    let copy = standIns.get(key);
    if (!copy) {
      copy = material.clone();
      const extent = covered[detail === 'low' ? 'high' : 'low'];
      copy.onBeforeCompile = (shader) =>
        hideInside(shader, extent, '(modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz');
      // Programs are shared by source: each detail reads its own extent.
      copy.customProgramCacheKey = () => `stand-in:${detail}`;
      standIns.set(key, copy);
    }
    return copy;
  }

  // Render modes: one material for everything, with the sky, the sea and the points put away.
  const clay = new THREE.MeshStandardMaterial({ color: 0xb0b0b0, roughness: 0.9 });
  const wire = new THREE.MeshBasicMaterial({ color: 0x38d6ff, wireframe: true });
  let waterShown = true;
  function setMode(mode: WorldMode) {
    scene.overrideMaterial = null;
    if (mode === 'clay') scene.overrideMaterial = clay;
    else if (mode === 'wireframe') scene.overrideMaterial = wire;
    const plain = mode === 'lit';
    plainMode = plain;
    cloudPoints.visible = plain;
    water.visible = plain && waterShown;
    light();
  }
  let plainMode = true;
  let weather: Weather | null = null;
  function setWeather(next: Weather | null) {
    weather = next;
    light();
  }

  let hour = 10.5;
  function setTime(next: number) {
    hour = next;
    light();
  }

  /**
   * Lights the world for the hour and the weather. Where the sun stands is ours; the colours, the haze and the fog are
   * the game's. How it exposes its pictures is not known: strengths are read as more or less than the usual.
   */
  function light() {
    const key = weather ? weatherAt(weather, hour) : null;
    const cover = weather?.clouds ?? 0;
    // The game's own colours turn to dawn at six and to dusk before eight.
    const [rise, fall] = [6, 20];
    const daytime = hour >= rise && hour <= fall;
    const sinceSet = (hour - fall + 24) % 24;
    const angle = daytime
      ? ((hour - rise) / (fall - rise)) * Math.PI
      : Math.PI + (sinceSet / (24 - (fall - rise))) * Math.PI;
    const elevation = Math.sin(angle);
    const direction = new THREE.Vector3(Math.cos(angle) * 0.9, elevation, -0.35).normalize();
    const uniforms = sky.material.uniforms;
    const set = (name: string, value: unknown) => {
      const uniform = uniforms[name];
      if (uniform) uniform.value = value;
    };
    set('sunPosition', direction.clone());
    set('rayleigh', (elevation > 0 ? 1.6 : 0.4) * (1 - 0.75 * cover));
    set('turbidity', key ? 2 + Math.min(key.haze, 6) * 2 : 4);
    set('mieCoefficient', 0.005);
    set('mieDirectionalG', 0.8);
    const day = Math.min(Math.max(elevation * 3, 0), 1);
    // Nights are lit enough to see where one flies.
    sun.intensity = 0.9 + day * 3;
    sun.color.setHSL(0.09 + day * 0.04, 0.6 - day * 0.4, 0.55 + day * 0.35);
    ambient.intensity = 0.9 + day * 0.9;
    ambient.color.setHex(0xbfd8ff);
    renderer.toneMappingExposure = 0.5;
    fog.color.setHSL(0.6, 0.25 * (1 - cover), 0.12 + day * 0.62 * (1 - 0.35 * cover));
    fog.density = key ? key.fog : 0.00018;
    if (key) {
      sun.color.multiply(new THREE.Color(...key.light));
      sun.intensity *= Math.min(key.lightStrength, 3) * (1 - 0.8 * cover);
      // Clouds take the light of the sun and give some back from everywhere.
      ambient.color.multiply(new THREE.Color(...key.ambient));
      ambient.intensity *= Math.sqrt(Math.min(key.ambientStrength, 3) / 0.3) * (1 + 0.25 * cover);
      ambient.intensity = Math.min(ambient.intensity, 2.6);
      fog.color.multiply(new THREE.Color(...key.sky));
    }
    // In a thick fog one sees no sky, only the fog; the sky of the night is a plain dark one.
    const thick = fog.density > 0.002;
    const night = elevation < -0.1;
    sky.visible = plainMode && !thick && !night;
    if (!plainMode) scene.background = new THREE.Color(0x121212);
    else if (thick) scene.background = fog.color;
    else scene.background = night ? new THREE.Color(0x0b1424) : null;
    cloudMaterial.color.setScalar(0.3 + 0.7 * day);
    sunDirection.copy(direction);
    lightGlow.visible = elevation < 0.25;
  }
  const sunDirection = new THREE.Vector3(0, 1, 0);

  // Layers: what the game moves by and lights with.
  const roadMaterial = new THREE.LineBasicMaterial({ vertexColors: true, fog: false });
  const roadLines = new THREE.LineSegments(new THREE.BufferGeometry(), roadMaterial);
  roadLines.frustumCulled = false;
  roadLines.visible = false;
  scene.add(roadLines);
  const glowMaterial = new THREE.PointsMaterial({
    size: 2.4,
    map: softDisc(),
    vertexColors: true,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false,
  });
  /** Lights show at dusk and by night. */
  const lightGlow = new THREE.Group();
  const lightPoints = new THREE.Points(new THREE.BufferGeometry(), glowMaterial);
  lightPoints.frustumCulled = false;
  lightPoints.visible = false;
  lightGlow.add(lightPoints);
  scene.add(lightGlow);
  function fill(
    object: THREE.LineSegments | THREE.Points,
    read: { positions: Float32Array; colours: Float32Array } | null,
    lift: number,
  ) {
    object.geometry.dispose();
    object.geometry = new THREE.BufferGeometry();
    object.visible = read !== null;
    if (!read) return;
    object.geometry.setAttribute('position', new THREE.BufferAttribute(turned(read.positions, lift), 3));
    object.geometry.setAttribute('color', new THREE.BufferAttribute(read.colours, 3));
  }

  type ShapeLayer = {
    shapes: Shape[];
    load: (shape: Shape) => Promise<string | null>;
    /** By offset; null: being read, or nothing to show. */
    shown: Map<number, THREE.Object3D | null>;
    busy: boolean;
  };
  const shapeLayers = new Map<ShapeKind, ShapeLayer>();
  function dropShape(piece: THREE.Object3D | null) {
    if (!piece) return;
    scene.remove(piece);
    piece.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      const geometry: unknown = object.geometry;
      if (geometry instanceof THREE.BufferGeometry) geometry.dispose();
      const material: unknown = object.material;
      if (material instanceof THREE.Material) material.dispose();
    });
  }
  function setShapes(kind: ShapeKind, shapes: Shape[] | null, load: ShapeLayer['load']) {
    for (const piece of shapeLayers.get(kind)?.shown.values() ?? []) dropShape(piece);
    if (shapes) shapeLayers.set(kind, { shapes, load, shown: new Map(), busy: false });
    else shapeLayers.delete(kind);
  }
  /** Reads the nearest piece missing of each layer; drops the far ones. */
  async function streamShapes(layer: ShapeLayer) {
    const x = camera.position.x;
    const y = -camera.position.z;
    for (const shape of layer.shapes) {
      if (!layer.shown.has(shape.offset) || awayFrom(shape, x, y) < SHAPES_FAR) continue;
      dropShape(layer.shown.get(shape.offset) ?? null);
      layer.shown.delete(shape.offset);
    }
    if (layer.busy) return;
    let next: Shape | null = null;
    let nearest = SHAPES_NEAR;
    for (const shape of layer.shapes) {
      const away = awayFrom(shape, x, y);
      if (away < nearest && !layer.shown.has(shape.offset)) {
        next = shape;
        nearest = away;
      }
    }
    if (!next) return;
    layer.busy = true;
    layer.shown.set(next.offset, null);
    try {
      const glb = await layer.load(next);
      const loaded = glb ? await loadGlb(glb, []) : null;
      const live = [...shapeLayers.values()].includes(layer) && layer.shown.has(next.offset);
      if (!loaded || gone() || !live) return;
      loaded.scene.traverse((object) => {
        if (!(object instanceof THREE.Mesh)) return;
        const own: unknown = object.material;
        const colour = own instanceof THREE.MeshStandardMaterial ? own.color : new THREE.Color(0xff4fa3);
        // Over what is drawn, see-through: it lies on the very same ground.
        object.material = new THREE.MeshBasicMaterial({
          color: colour,
          transparent: true,
          opacity: 0.45,
          depthWrite: false,
          side: THREE.DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: -4,
          polygonOffsetUnits: -4,
        });
        object.renderOrder = 2;
      });
      layer.shown.set(next.offset, loaded.scene);
      scene.add(loaded.scene);
    } catch {
      // A piece that does not read stays out: its neighbours come.
    } finally {
      layer.busy = false;
    }
  }
  light();

  function resize() {
    const { clientWidth, clientHeight } = host;
    if (clientWidth === 0 || clientHeight === 0) return;
    renderer.setSize(clientWidth, clientHeight);
    camera.aspect = clientWidth / clientHeight;
    camera.updateProjectionMatrix();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  resize();

  // Flying: WASD / ZQSD / arrows to move, Space and C to rise and sink, Shift for speed; drag to look.
  let speed = 25;
  const pressed = new Set<string>();
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLInputElement) return;
    pressed.add(event.code);
    if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.code)) event.preventDefault();
  };
  const onKeyUp = (event: KeyboardEvent) => pressed.delete(event.code);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  let dragging: { x: number; y: number } | null = null;
  /** Where a press began: a release there is a click. */
  let pressedAt: { x: number; y: number } | null = null;
  const onDown = (event: PointerEvent) => {
    dragging = { x: event.clientX, y: event.clientY };
    pressedAt = dragging;
    renderer.domElement.setPointerCapture(event.pointerId);
    renderer.domElement.focus();
  };
  const onMove = (event: PointerEvent) => {
    if (!dragging) return;
    camera.rotation.y -= (event.clientX - dragging.x) * 0.0035;
    camera.rotation.x = Math.min(Math.max(camera.rotation.x - (event.clientY - dragging.y) * 0.0035, -1.5), 1.5);
    dragging = { x: event.clientX, y: event.clientY };
  };
  const onUp = (event: PointerEvent) => {
    dragging = null;
    if (pressedAt && Math.hypot(event.clientX - pressedAt.x, event.clientY - pressedAt.y) < 4) pick(event);
    pressedAt = null;
  };
  const raycaster = new THREE.Raycaster();
  const marker = new THREE.Box3Helper(new THREE.Box3(), new THREE.Color('#ff4fa3'));
  marker.visible = false;
  scene.add(marker);
  function pick(event: PointerEvent) {
    const rect = renderer.domElement.getBoundingClientRect();
    raycaster.setFromCamera(
      new THREE.Vector2(
        ((event.clientX - rect.left) / rect.width) * 2 - 1,
        -((event.clientY - rect.top) / rect.height) * 2 + 1,
      ),
      camera,
    );
    const groups = [...cells.values()].filter((value): value is THREE.Group => value !== 'loading');
    const hits = raycaster.intersectObjects(groups, true);
    for (const hit of hits) {
      const { object, instanceId } = hit;
      if (!(object instanceof THREE.InstancedMesh) || instanceId === undefined) continue;
      const placed: unknown = object.userData['placed'];
      const detail: unknown = object.userData['detail'];
      if (!Array.isArray(placed) || (detail !== 'high' && detail !== 'low' && detail !== 'far')) continue;
      const name: unknown = object.userData['name'];
      const matrix: unknown = placed[instanceId];
      if (typeof name !== 'string' || !(matrix instanceof THREE.Matrix4)) continue;
      const at3 = new THREE.Vector3().setFromMatrixPosition(matrix);
      // A stand-in put away under finer cells is not what one sees.
      if (detail !== 'high') {
        const extent = covered[detail === 'low' ? 'high' : 'low'];
        if (at3.x >= extent.min.x && at3.x <= extent.max.x && at3.z >= extent.min.y && at3.z <= extent.max.y) continue;
      }
      const instance = new THREE.Matrix4();
      object.getMatrixAt(instanceId, instance);
      const own: unknown = object.geometry;
      if (own instanceof THREE.BufferGeometry) {
        if (!own.boundingBox) own.computeBoundingBox();
        if (own.boundingBox) marker.box.copy(own.boundingBox).applyMatrix4(instance);
        marker.visible = true;
      }
      onPick({ name, x: at3.x, y: -at3.z, z: at3.y, distance: hit.distance, detail });
      return;
    }
    marker.visible = false;
    onPick(null);
  }
  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    speed = Math.min(Math.max(speed * (event.deltaY < 0 ? 1.15 : 1 / 1.15), 2), 400);
  };
  renderer.domElement.addEventListener('pointerdown', onDown);
  renderer.domElement.addEventListener('pointermove', onMove);
  renderer.domElement.addEventListener('pointerup', onUp);
  renderer.domElement.addEventListener('wheel', onWheel, { passive: false });

  function teleport(x: number, y: number, view: { z?: number; yaw?: number; pitch?: number } = {}) {
    camera.position.set(x, view.z ?? groundNear(points, x, y) + 35, -y);
    camera.rotation.set(view.pitch ?? -0.25, view.yaw ?? 0, 0);
  }
  teleport(start.x, start.y);

  // Streaming.
  let rings = 1;
  let farShown = true;
  /** When a cell that failed may be asked for again. */
  const retryAt = new Map<string, number>();
  const cells = new Map<string, THREE.Group | 'loading'>();
  const templates = new Map<string, Promise<LoadedModel>>();
  let fetching: string | null = null;
  let error: string | null = null;
  /** Set when the view goes: work still in flight stops there. */
  const life = { disposed: false };
  const gone = () => life.disposed;

  type Place = { column: number; row: number; size: number; detail: Detail };
  const keyOf = ({ column, row, detail }: Place) => `${detail}:${column},${row}`;
  /** The square each cell on screen covers. */
  const places = new Map<string, Place>();

  async function buildCell(key: string, place: Place) {
    const manifest = await loadCell(place.column, place.row, place.size, place.detail);
    if (gone()) return;
    const response = await fetch(convertFileSrc(manifest));
    const json: unknown = await response.json();
    const models: unknown = typeof json === 'object' && json !== null ? Reflect.get(json, 'models') : null;
    const group = new THREE.Group();
    if (gone() || !cells.has(key)) return;
    // The cell shows at once and fills in as its models arrive.
    cells.set(key, group);
    scene.add(group);
    hideLoaded();
    if (!Array.isArray(models)) return;
    // Placements by model: each model is loaded once (a few at a time, for every cell together), then placed.
    const byModel = new Map<string, { name: string; matrices: number[][] }>();
    for (const part of models.filter(isPart)) {
      const known = byModel.get(part.glb);
      if (known) known.matrices.push(part.matrix);
      else byModel.set(part.glb, { name: part.name, matrices: [part.matrix] });
    }
    // Not awaited: the next cell is fetched while these models load.
    void Promise.all(
      [...byModel].map(async ([glb, { name, matrices }]) => {
        let template = templates.get(glb);
        if (!template) {
          template = queued(() => loadGlb(glb, []).then(shrink));
          templates.set(glb, template);
        }
        const loaded = await template.catch(() => null);
        // The cell may have been dropped meanwhile.
        if (!loaded || gone() || cells.get(key) !== group) return;
        // One instanced mesh per mesh of the model, for all its placements in the cell: a draw call each, not one
        // per placement (a block has thousands).
        loaded.scene.updateMatrixWorld(true);
        const placements = matrices.map((matrix) => new THREE.Matrix4().fromArray(matrix));
        loaded.scene.traverse((object) => {
          if (!(object instanceof THREE.Mesh) || object instanceof THREE.SkinnedMesh) return;
          const geometry: unknown = object.geometry;
          const material: unknown = object.material;
          if (!(geometry instanceof THREE.BufferGeometry)) return;
          const materials = Array.isArray(material) ? material : [material];
          if (!materials.every((item): item is THREE.Material => item instanceof THREE.Material)) return;
          const drawn = materials.map((item) => materialFor(item, place.detail));
          const instanced = new THREE.InstancedMesh(
            geometry,
            Array.isArray(material) ? drawn : drawn[0],
            placements.length,
          );
          instanced.userData['name'] = name;
          instanced.userData['detail'] = place.detail;
          instanced.userData['placed'] = placements;
          const local = object.matrixWorld;
          placements.forEach((placement, index) => {
            instanced.setMatrixAt(index, new THREE.Matrix4().multiplyMatrices(placement, local));
          });
          instanced.instanceMatrix.needsUpdate = true;
          instanced.computeBoundingSphere();
          // Nothing here moves.
          instanced.matrixAutoUpdate = false;
          instanced.matrixWorldAutoUpdate = false;
          if (!geometry.boundingSphere) geometry.computeBoundingSphere();
          instanced.userData['size'] =
            (geometry.boundingSphere?.radius ?? 1) *
            Math.max(...placements.map((item) => item.getMaxScaleOnAxis()), 0.01);
          group.add(instanced);
        });
      }),
    );
  }

  /** Model loads in flight, and those waiting: a city block holds hundreds of models, and loading them all at once
   * runs the view out of memory. */
  let running = 0;
  const waiting: (() => void)[] = [];
  function queued<T>(job: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        running++;
        job()
          .then(resolve, reject)
          .finally(() => {
            running--;
            waiting.shift()?.();
          });
      };
      if (running < 4) start();
      else waiting.push(start);
    });
  }

  /** Fetches the nearest missing cell, one at a time; drops the far ones. */
  async function stream() {
    if (fetching || gone()) return;
    const levels = [{ detail: 'high' as Detail, size: CELL, rings }, ...(farShown ? FAR_CELLS : [])];
    // What is near first, then the stand-ins, each level from the camera outwards.
    const wanted: Place[] = [];
    for (const level of levels) {
      const column = Math.floor(camera.position.x / level.size);
      const row = Math.floor(-camera.position.z / level.size);
      const squares: (Place & { away: number })[] = [];
      for (let dx = -level.rings; dx <= level.rings; dx++) {
        for (let dy = -level.rings; dy <= level.rings; dy++) {
          squares.push({
            column: column + dx,
            row: row + dy,
            size: level.size,
            detail: level.detail,
            away: dx * dx + dy * dy,
          });
        }
      }
      wanted.push(...squares.sort((a, b) => a.away - b.away));
    }
    for (const [key, value] of cells) {
      const place = places.get(key);
      const level = place && levels.find((item) => item.detail === place.detail);
      const gone2 =
        !place ||
        !level ||
        Math.abs(place.column - Math.floor(camera.position.x / place.size)) > level.rings + 1 ||
        Math.abs(place.row - Math.floor(-camera.position.z / place.size)) > level.rings + 1;
      if (!gone2) continue;
      if (value !== 'loading') scene.remove(value);
      cells.delete(key);
      places.delete(key);
      hideLoaded();
    }
    const now = performance.now();
    const next = wanted.find((place) => !cells.has(keyOf(place)) && (retryAt.get(keyOf(place)) ?? 0) < now);
    if (!next) return;
    const key = keyOf(next);
    cells.set(key, 'loading');
    places.set(key, next);
    fetching = `${next.column}, ${next.row}${next.detail === 'high' ? '' : ` (${next.detail})`}`;
    try {
      await buildCell(key, next);
      error = null;
    } catch (failure) {
      error = String(failure);
      cells.delete(key);
      places.delete(key);
      // Not again at once: the cells after it get their turn.
      retryAt.set(key, performance.now() + 30_000);
    } finally {
      fetching = null;
    }
  }
  /** The extent of the loaded cells, where what is coarser gives way to them. */
  function hideLoaded() {
    const shown = [...cells]
      .filter(([, value]) => value !== 'loading')
      .flatMap(([key]) => {
        const place = places.get(key);
        return place ? [place] : [];
      });
    const cover = (extent: Extent, list: Place[]) => {
      if (list.length === 0) {
        extent.min.set(1, 1);
        extent.max.set(0, 0);
        return;
      }
      // three.js x is RAGE x; three.js z is minus RAGE y.
      extent.min.set(
        Math.min(...list.map((place) => place.column * place.size)),
        Math.min(...list.map((place) => -(place.row + 1) * place.size)),
      );
      extent.max.set(
        Math.max(...list.map((place) => (place.column + 1) * place.size)),
        Math.max(...list.map((place) => -place.row * place.size)),
      );
    };
    for (const detail of ['high', 'low', 'far'] as const) {
      cover(
        covered[detail],
        shown.filter((place) => place.detail === detail),
      );
    }
    cover(
      coveredByAny,
      shown.filter((place) => place.detail !== 'far'),
    );
  }

  const spot = new THREE.Vector3();
  /** Puts away what is too small to be seen from here: most of a city is small things. */
  function cull() {
    for (const value of cells.values()) {
      if (value === 'loading') continue;
      for (const mesh of value.children) {
        if (!(mesh instanceof THREE.InstancedMesh)) continue;
        const size: unknown = mesh.userData['size'];
        const placed: unknown = mesh.userData['placed'];
        if (typeof size !== 'number' || !Array.isArray(placed)) continue;
        // Its instances are all over the cell: the nearest one tells.
        const reach = size / SEEN + size;
        mesh.visible = placed.some(
          (item) =>
            item instanceof THREE.Matrix4 && spot.setFromMatrixPosition(item).distanceTo(camera.position) < reach,
        );
      }
    }
  }

  const streamer = window.setInterval(() => {
    cull();
    void stream();
    for (const layer of shapeLayers.values()) void streamShapes(layer);
  }, 300);

  let frameId = 0;
  let last = performance.now();
  let frames = 0;
  let fps = 0;
  let fpsAt = last;
  let statusAt = 0;
  const forward = new THREE.Vector3();
  const right = new THREE.Vector3();
  function render(now: number) {
    frameId = requestAnimationFrame(render);
    const delta = Math.min((now - last) / 1000, 0.1);
    last = now;
    const step = speed * delta * (pressed.has('ShiftLeft') || pressed.has('ShiftRight') ? 4 : 1);
    camera.getWorldDirection(forward);
    right.crossVectors(forward, camera.up).normalize();
    const move = (keys: string[]) => keys.some((key) => pressed.has(key));
    if (move(['KeyW', 'KeyZ', 'ArrowUp'])) camera.position.addScaledVector(forward, step);
    if (move(['KeyS', 'ArrowDown'])) camera.position.addScaledVector(forward, -step);
    if (move(['KeyD', 'ArrowRight'])) camera.position.addScaledVector(right, step);
    if (move(['KeyA', 'KeyQ', 'ArrowLeft'])) camera.position.addScaledVector(right, -step);
    if (move(['Space', 'KeyE'])) camera.position.y += step;
    if (move(['KeyC', 'ControlLeft'])) camera.position.y -= step;
    sun.position.copy(camera.position).addScaledVector(sunDirection, 500);
    sun.target.position.copy(camera.position);
    sky.position.copy(camera.position);
    renderer.render(scene, camera);
    frames++;
    if (now - fpsAt > 1000) {
      fps = Math.round((frames * 1000) / (now - fpsAt));
      frames = 0;
      fpsAt = now;
    }
    if (now - statusAt > 250) {
      statusAt = now;
      const heading = ((((-camera.rotation.y * 180) / Math.PI) % 360) + 360) % 360;
      let loaded = 0;
      for (const value of cells.values()) if (value !== 'loading') loaded++;
      onStatus({
        x: camera.position.x,
        y: -camera.position.z,
        z: camera.position.y,
        heading,
        fps,
        loaded,
        waiting: [...cells.values()].filter((value) => value === 'loading').length,
        fetching,
        error,
      });
    }
  }
  frameId = requestAnimationFrame(render);

  return {
    setTime,
    setWater(shown) {
      waterShown = shown;
      water.visible = shown && scene.overrideMaterial === null;
    },
    setMode,
    setWeather,
    setRoads: (buffer) => fill(roadLines, buffer ? readRoads(buffer, true) : null, 0.6),
    setLights: (buffer) => fill(lightPoints, buffer ? readLights(buffer, true) : null, 0),
    setShapes,
    setFar(shown) {
      farShown = shown;
    },
    view: () => ({
      x: camera.position.x,
      y: -camera.position.z,
      z: camera.position.y,
      yaw: camera.rotation.y,
      pitch: camera.rotation.x,
    }),
    capturable: {
      canvas: renderer.domElement,
      picture: () => pictureOf(renderer.domElement, () => renderer.render(scene, camera)),
    },
    setSpeed(next) {
      speed = next;
    },
    setDetail(next) {
      rings = Math.min(Math.max(Math.round(next), 1), 4);
    },
    teleport,
    dispose() {
      life.disposed = true;
      cancelAnimationFrame(frameId);
      window.clearInterval(streamer);
      observer.disconnect();
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      cloudGeometry.dispose();
      cloudMaterial.dispose();
      for (const material of standIns.values()) material.dispose();
      for (const layer of shapeLayers.values()) for (const piece of layer.shown.values()) dropShape(piece);
      roadLines.geometry.dispose();
      roadMaterial.dispose();
      lightPoints.geometry.dispose();
      glowMaterial.map?.dispose();
      glowMaterial.dispose();
      clay.dispose();
      wire.dispose();
      marker.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}
