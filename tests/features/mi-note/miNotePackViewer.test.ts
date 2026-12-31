import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after, afterEach, beforeEach } from 'node:test';
import { createElement, useReducer } from 'react';
import * as THREE from 'three';
import { DRIF_EFFECTS, CARD_NFT_2_NEUTRAL_CARD_EFFECT, type DrifCardConfig } from '../../../src/drifCards.ts';
import type { MiNotePackControls } from '../../../src/components/MiNotePackViewer.tsx';
import { createMiNoteCardMaterial } from '../../../src/lib/miNoteCardMaterial.ts';
import { createMiNoteRevealState, reduceMiNoteReveal, reduceMiNoteInventoryReveal, type MiNoteRevealEvent, type MiNoteRevealState } from '../../../src/lib/miNoteCardReveal.ts';
import { MI_NOTE_CARD_HEIGHT, MI_NOTE_CARD_WIDTH, MI_NOTE_LEAF_WIDTH, sampleMiNoteFolderPose } from '../../../src/lib/miNotePackModel.ts';
import { MI_NOTE_PACK_STARS, type MiNotePackStar } from '../../../src/lib/miNotePackStars.ts';
import { MI_NOTE_STAR_VERTICAL_DEFAULT } from '../../../src/lib/miNoteStarFolds.ts';
import { DEFAULT_MI_NOTE_STICKER_EFFECT_SETTINGS, type MiNoteStickerEffectSettings } from '../../../src/lib/miNoteStickerEffects.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import type { MiNotePackSound } from '../../../src/lib/miNotePackSounds.ts';

const { dom, setMediaQueryMatches } = setupFrontendDom();
const { act, cleanup, render } = await import('@testing-library/react');
const frames = new Map<number, FrameRequestCallback>();
let nextFrameId = 0;
let time = 1000;
Object.defineProperty(performance, 'now', { configurable: true, value: () => time });
let viewportWidth = 900;
let viewportHeight = 700;
const requestFrame = (callback: FrameRequestCallback) => {
  frames.set(++nextFrameId, callback);
  return nextFrameId;
};
const cancelFrame = (id: number) => { frames.delete(id); };
for (const target of [globalThis, window]) {
  Object.defineProperty(target, 'requestAnimationFrame', { configurable: true, value: requestFrame });
  Object.defineProperty(target, 'cancelAnimationFrame', { configurable: true, value: cancelFrame });
}
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => viewportWidth });
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => viewportHeight });
class FakeResizeObserver {
  constructor(readonly callback: () => void) {}
  observe() { observers.add(this); }
  disconnect() { observers.delete(this); }
}
const observers = new Set<FakeResizeObserver>();
Object.defineProperty(globalThis, 'ResizeObserver', {
  configurable: true,
  value: FakeResizeObserver,
});

class FakeWebGLRenderer {
  domElement = document.createElement('canvas');
  scene: THREE.Scene | null = null;
  camera: THREE.PerspectiveCamera | null = null;
  disposeCount = 0;
  get disposed() { return this.disposeCount > 0; }
  pixelRatio = 1;
  initializedTextures: THREE.Texture[] = [];
  debug: { onShaderError?: () => void } = {};
  shaderFailure: 'compile' | 'render' | null = null;
  sizeChanges: { width: number; height: number; pixelRatio: number }[] = [];
  setClearColor() {}
  setDrawingBufferSize(width: number, height: number, pixelRatio: number) {
    this.pixelRatio = pixelRatio;
    this.sizeChanges.push({ width, height, pixelRatio });
  }
  compile() {
    assert.equal(this.disposed, false);
    if (this.shaderFailure === 'compile') this.debug.onShaderError?.();
  }
  initTexture(texture: THREE.Texture) { this.initializedTextures.push(texture); }
  render(scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
    assert.equal(this.disposed, false);
    this.scene = scene;
    this.camera = camera;
    if (this.shaderFailure === 'render') this.debug.onShaderError?.();
  }
  dispose() { this.disposeCount++; }
  getContext() { return { isContextLost: () => false }; }
  forceContextLoss() {}
  constructor(readonly options: THREE.WebGLRendererParameters) { renderers.push(this); }
}
const renderers: FakeWebGLRenderer[] = [];

type TestModel = {
  group: THREE.Group;
  flipRoot: THREE.Group;
  book: THREE.Group;
  left: THREE.Group;
  right: THREE.Group;
  ready: Promise<void>;
  resolveReady: () => void;
  phase: number;
  sealStarts: number;
  sealDuration: number;
  sealUpdates: { elapsed: number; reduced: boolean; motion: number }[];
  sealEffectSettings: MiNoteStickerEffectSettings[];
  sealVerticalPosition: number;
  sealSizeScale: number;
  disposeCount: number;
  readonly disposed: boolean;
  setFolderPhase: (phase: number) => void;
  setSealFoldPosition: () => void;
  setSealRotationOffsetDegrees: () => void;
  setSealVerticalPosition: (value: number) => void;
  setSealSizeScale: (value: number) => void;
  setSealEffectSettings: (settings: MiNoteStickerEffectSettings) => void;
  getSealFocus: (target: THREE.Vector3) => THREE.Vector3;
  startSealPeel: () => void;
  updateSeal: (elapsed: number, reduced: boolean, motion: number) => boolean;
  dispose: () => void;
};

function createTestModel({ star, verticalPosition = MI_NOTE_STAR_VERTICAL_DEFAULT, sizeScale = star.sizeScale }: { star: MiNotePackStar; verticalPosition?: number; sizeScale?: number }): TestModel {
  const group = new THREE.Group();
  const flipRoot = new THREE.Group();
  const book = new THREE.Group();
  const left = new THREE.Group();
  const right = new THREE.Group();
  group.add(flipRoot);
  flipRoot.add(book);
  book.add(left, right);
  let resolveReady!: () => void;
  const ready = new Promise<void>(resolve => { resolveReady = resolve; });
  const model = {
    group, flipRoot, book, left, right, ready, resolveReady,
    phase: 0,
    sealStarts: 0,
    sealDuration: 0.2,
    sealUpdates: [] as TestModel['sealUpdates'],
    sealEffectSettings: [] as MiNoteStickerEffectSettings[],
    sealVerticalPosition: verticalPosition,
    sealSizeScale: sizeScale,
    disposeCount: 0,
    get disposed() { return this.disposeCount > 0; },
    setFolderPhase(phase: number) {
      const pose = sampleMiNoteFolderPose(phase);
      model.phase = pose.phase;
      left.rotation.y = pose.frontAngle;
      left.position.copy(pose.leftPosition);
      right.rotation.y = -pose.backAngle;
      right.position.copy(pose.rightPosition);
      book.position.x = pose.bookX;
    },
    setSealFoldPosition() {},
    setSealRotationOffsetDegrees() {},
    setSealVerticalPosition(value: number) { model.sealVerticalPosition = value; },
    setSealSizeScale(value: number) { model.sealSizeScale = value; },
    setSealEffectSettings(settings: MiNoteStickerEffectSettings) { model.sealEffectSettings.push({ ...settings }); },
    getSealFocus(target: THREE.Vector3) { return target.set(0.6, 0.05 + (0.5 - model.sealVerticalPosition) * 1.82, 0.03); },
    startSealPeel() { model.sealStarts += 1; },
    updateSeal(elapsed: number, reduced: boolean, motion: number) {
      model.sealUpdates.push({ elapsed, reduced, motion });
      return reduced || elapsed >= model.sealDuration;
    },
    dispose() { model.disposeCount++; group.removeFromParent(); },
  };
  model.setFolderPhase(0);
  models.push(model);
  return model;
}
const models: TestModel[] = [];
type TestSurface = ReturnType<typeof createMiNoteCardMaterial> & {
  card: DrifCardConfig;
  ready: Promise<void>;
  resolveReady: () => void;
  rejectReady: (error: Error) => void;
  effectReadiness: Map<string, Promise<void>>;
  effects: DrifCardConfig['effect'][];
  updates: number;
  disposed: boolean;
  disposeCalls: number;
};
const surfaces: TestSurface[] = [];
const sounds: MiNotePackSound[] = [];
const deferredSounds = new Set<MiNotePackSound>();
const pendingSounds: { sound: MiNotePackSound; isActive: () => boolean }[] = [];
let soundPreloads = 0;
let soundUnlocks = 0;
let deferSurfaceReady = false;
function createTestSurface(card: DrifCardConfig): TestSurface {
  const actual = createMiNoteCardMaterial(card, { loadTexture: async () => new THREE.Texture() });
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  if (!deferSurfaceReady) resolveReady();
  const surface: TestSurface = {
    card,
    material: actual.material,
    ready, resolveReady, rejectReady,
    effectReadiness: new Map<string, Promise<void>>(),
    effects: [] as DrifCardConfig['effect'][],
    updates: 0,
    disposed: false,
    disposeCalls: 0,
    setEffect(effect: DrifCardConfig['effect']) {
      surface.effects.push(effect);
      return (surface.effectReadiness.get(effect.effectKey) ?? ready).then(() => actual.setEffect(effect));
    },
    update(mesh: THREE.Object3D, camera: THREE.Camera) { surface.updates += 1; actual.update(mesh, camera); },
    dispose() { surface.disposed = true; surface.disposeCalls += 1; actual.dispose(); },
  };
  surfaces.push(surface);
  return surface;
}
const bridgeKey = '__miNotePackViewerTest';
Object.defineProperty(globalThis, bridgeKey, { configurable: true, value: {
  FakeWebGLRenderer, createTestModel, createTestSurface,
  async preloadMiNotePackSounds() { soundPreloads += 1; },
  async unlockMiNotePackSounds() { soundUnlocks += 1; },
  async playMiNotePackSound(sound: MiNotePackSound, isActive: () => boolean) {
    if (deferredSounds.has(sound)) pendingSounds.push({ sound, isActive });
    else if (isActive()) sounds.push(sound);
  },
} });
const imports = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/lib/webglRuntime.ts') || context.parentURL?.includes('/mi-note-pack-viewer/')) {
      if (specifier === 'three') return { url: 'test:mi-note-viewer-three', shortCircuit: true };
      if (specifier.endsWith('/miNoteCardMaterial')) return { url: 'test:mi-note-card-material', shortCircuit: true };
      if (specifier.endsWith('/miNotePackModel')) return { url: 'test:mi-note-viewer-model', shortCircuit: true };
      if (specifier.endsWith('/miNotePackSounds')) return { url: 'test:mi-note-viewer-sounds', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'test:mi-note-viewer-sounds') return { format: 'module', shortCircuit: true,
      source: `export const { preloadMiNotePackSounds, unlockMiNotePackSounds, playMiNotePackSound } = globalThis.${bridgeKey};` };
    if (url === 'test:mi-note-card-material') return { format: 'module', shortCircuit: true, source: `export const createMiNoteCardMaterial = globalThis.${bridgeKey}.createTestSurface;` };
    if (url === 'test:mi-note-viewer-three') {
      return {
        format: 'module', shortCircuit: true,
        source: `export * from ${JSON.stringify(import.meta.resolve('three'))}; export const WebGLRenderer = globalThis.${bridgeKey}.FakeWebGLRenderer;`,
      };
    }
    if (url === 'test:mi-note-viewer-model') {
      return {
        format: 'module', shortCircuit: true,
        source: `export * from ${JSON.stringify(new URL('../../../src/lib/miNotePackModel.ts', import.meta.url).href)}; export const createMiNotePackModel = globalThis.${bridgeKey}.createTestModel;`,
      };
    }
    return nextLoad(url, context);
  },
});
const { default: MiNotePackViewer } = await import('../../../src/components/MiNotePackViewer.tsx');
imports.deregister();

beforeEach(() => {
  deferSurfaceReady = false;
  surfaces.length = 0;
  models.length = 0;
  renderers.length = 0;
  sounds.length = 0;
  deferredSounds.clear();
  pendingSounds.length = 0;
  soundPreloads = soundUnlocks = 0;
  time = 1000;
  viewportWidth = 900;
  viewportHeight = 700;
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 });
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', true);
});
afterEach(() => {
  cleanup();
  assert.equal(frames.size, 0);
  assert.equal(observers.size, 0);
  for (const model of models) assert.equal(model.disposeCount, 1);
  for (const surface of surfaces) assert.equal(surface.disposeCalls, 1);
  for (const renderer of renderers) assert.equal(renderer.disposeCount, 1);
});
after(() => { Reflect.deleteProperty(globalThis, bridgeKey); dom.window.close(); });

function advanceFrame(elapsed = 50) {
  assert.ok(frames.size, 'The viewer must schedule work until its transition completes');
  act(() => {
    time += elapsed;
    const pending = [...frames.values()];
    frames.clear();
    pending.forEach(callback => callback(time));
  });
}

function advanceFrames(count = 80) {
  for (let index = 0; frames.size && index < count; index += 1) advanceFrame();
}

function settle() {
  advanceFrames(160);
  assert.equal(frames.size, 0, 'The viewer should become idle after its animations finish');
}

function resizeViewport(width: number, height: number) {
  act(() => {
    viewportWidth = width;
    viewportHeight = height;
    observers.forEach(observer => observer.callback());
  });
  settle();
}

function harness(
  initialState = createMiNoteRevealState(),
  interactionEnabled = true,
  initialLayout: { star?: MiNotePackStar; verticalPosition?: number; sizeScale?: number } = { verticalPosition: 0.5, sizeScale: 1 },
  options: { cardsAvailable?: boolean; activationEnabled?: boolean; inventoryReveal?: boolean; rejectActivation?: boolean; previewVisible?: boolean } = {},
) {
  const controls = { current: null as MiNotePackControls | null };
  const events: MiNoteRevealEvent[] = [];
  const readyChanges: boolean[] = [];
  const cardReadyChanges: boolean[] = [];
  const cardErrors: (Error | null)[] = [];
  const errors: Error[] = [];
  type TestCard = Extract<DrifCardConfig, { foilSrc: string; textureSrc: string }>;
  let cards: readonly [TestCard, TestCard] = [
    { imageSrc: '/card-a.png', textureSrc: '/mask-a.png', foilSrc: '/foil-a.png', effect: DRIF_EFFECTS['swshp-SWSH179'] },
    { imageSrc: '/card-b.png', textureSrc: '/mask-b.png', foilSrc: '/foil-b.png', effect: DRIF_EFFECTS['swshp-SWSH179'] },
  ] as const;
  let cardEffect: DrifCardConfig['effect'] = DRIF_EFFECTS['swshp-SWSH179'];
  const star = initialLayout.star ?? { id: 'test', name: 'Test star', src: '/star.png', foldPosition: 0.573, rotationOffsetDegrees: 0, sizeScale: 1 };
  let state = initialState;
  let generation = 0;
  let effectSettings = { ...DEFAULT_MI_NOTE_STICKER_EFFECT_SETTINGS };
  let inspectSticker = false;
  let verticalPosition = initialLayout.verticalPosition;
  let sizeScale = initialLayout.sizeScale;
  let cardsAvailable = options.cardsAvailable ?? true;
  let activationEnabled = options.activationEnabled;
  let previewVisible = options.previewVisible;
  function Harness({ effectSettings, inspectSticker }: { effectSettings: MiNoteStickerEffectSettings; inspectSticker: boolean }) {
    const [current, dispatch] = useReducer(options.inventoryReveal ? reduceMiNoteInventoryReveal : reduceMiNoteReveal, initialState);
    state = current;
    return createElement(MiNotePackViewer, {
      color: '#3559b7', star, foldPosition: 0.573, rotationOffsetDegrees: 0, verticalPosition, sizeScale, effectSettings, inspectSticker,
      cards: cardsAvailable ? cards : undefined, cardEffect, onCardsReadyChange(ready) { cardReadyChanges.push(ready); },
      state: current, interactionEnabled, activationEnabled, previewVisible, controlsRef: controls,
      onEvent(event) { events.push(event); if (event.type !== 'activate' || !options.rejectActivation) dispatch(event); },
      onReadyChange(ready) { readyChanges.push(ready); dispatch({ type: 'ready', ready: ready && (!options.inventoryReveal || cardsAvailable) }); },
      onError(error) { errors.push(error); },
      onCardsError(error) { cardErrors.push(error); },
      onBackgroundTap() {},
    });
  }
  const view = render(createElement(Harness, { key: generation, effectSettings, inspectSticker }));
  return {
    view, controls, events, readyChanges, cardReadyChanges, cardErrors, errors,
    get state() { return state; },
    get cards() { return cards; },
    setInteractionEnabled(value: boolean) {
      interactionEnabled = value;
      view.rerender(createElement(Harness, { key: generation, effectSettings, inspectSticker }));
    },
    setActivationEnabled(value: boolean) {
      activationEnabled = value;
      view.rerender(createElement(Harness, { key: generation, effectSettings, inspectSticker }));
    },
    setPreviewVisible(value: boolean) {
      previewVisible = value;
      view.rerender(createElement(Harness, { key: generation, effectSettings, inspectSticker }));
    },
    setCardsAvailable(value: boolean) {
      cardsAvailable = value;
      view.rerender(createElement(Harness, { key: generation, effectSettings, inspectSticker }));
    },
    count(type: MiNoteRevealEvent['type']) { return events.filter(event => event.type === type).length; },
    setCards(next: typeof cards) {
      cards = next;
      view.rerender(createElement(Harness, { key: generation, effectSettings, inspectSticker }));
    },
    setCardEffect(effect: DrifCardConfig['effect']) {
      cardEffect = effect;
      view.rerender(createElement(Harness, { key: generation, effectSettings, inspectSticker }));
    },
    setEffectSettings(settings: MiNoteStickerEffectSettings) {
      effectSettings = settings;
      view.rerender(createElement(Harness, { key: generation, effectSettings, inspectSticker }));
    },
    setInspectSticker(value: boolean) {
      inspectSticker = value;
      view.rerender(createElement(Harness, { key: generation, effectSettings, inspectSticker }));
    },
    setVerticalPosition(value: number) {
      verticalPosition = value;
      view.rerender(createElement(Harness, { key: generation, effectSettings, inspectSticker }));
    },
    setSizeScale(value: number) {
      sizeScale = value;
      view.rerender(createElement(Harness, { key: generation, effectSettings, inspectSticker }));
    },
    reset() { view.rerender(createElement(Harness, { key: ++generation, effectSettings, inspectSticker })); },
  };
}

function currentState(run: { state: MiNoteRevealState }): MiNoteRevealState {
  return run.state;
}

async function makeReady(model = models.at(-1)!) {
  await act(async () => { model.resolveReady(); await model.ready; });
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) settle();
  else advanceFrames();
}

function pointerControls(run: ReturnType<typeof harness>) {
  const host = run.view.getByRole('group', { name: 'Interactive Mi Note Cards folder' });
  const captured = new Set<number>();
  Object.assign(host, {
    setPointerCapture(id: number) { captured.add(id); },
    hasPointerCapture(id: number) { return captured.has(id); },
    releasePointerCapture(id: number) { captured.delete(id); },
  });
  const surface = new THREE.Mesh(new THREE.PlaneGeometry(1.29, 1.82), new THREE.MeshBasicMaterial());
  surface.position.z = 0.03;
  models.at(-1)!.group.add(surface);
  const dispatch = (type: string, x = viewportWidth / 2, y = viewportHeight / 2, pointerType = 'mouse', overrides: Partial<PointerEvent> = {}) => {
    const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, button: overrides.button ?? 0, clientX: x, clientY: y });
    Object.defineProperties(event, {
      pointerId: { value: overrides.pointerId ?? 1 },
      pointerType: { value: pointerType },
      isPrimary: { value: overrides.isPrimary ?? true },
      timeStamp: { value: overrides.timeStamp ?? time },
    });
    act(() => host.dispatchEvent(event));
  };
  return {
    dispatch, host, captured,
    tap(pointerType = 'mouse', x = viewportWidth / 2, y = viewportHeight / 2) {
      dispatch('pointerdown', x, y, pointerType);
      dispatch('pointerup', x, y, pointerType);
    },
  };
}

function tapSparkles() {
  const points = renderers.at(-1)!.scene!.getObjectByName('mi-note-tap-sparkles');
  assert.ok(points instanceof THREE.Points);
  return points;
}

function homeFor(model: ReturnType<typeof createTestModel>, index: 0 | 1) {
  const parent = index === 0 ? model.left : model.right;
  const anchor = parent.children[0];
  assert.ok(anchor);
  return {
    parent, anchor,
    position: anchor.position.clone(),
    quaternion: anchor.quaternion.clone(),
    scale: anchor.scale.clone(),
  };
}

function assertHome(home: ReturnType<typeof homeFor>) {
  assert.equal(home.anchor.parent, home.parent);
  assert.ok(home.anchor.position.equals(home.position));
  assert.ok(home.anchor.quaternion.equals(home.quaternion));
  assert.ok(home.anchor.scale.equals(home.scale));
  assert.equal(home.anchor.children.length, 1);
}

function cardScreenPosition(home: ReturnType<typeof homeFor>) {
  const point = home.anchor.getWorldPosition(new THREE.Vector3()).project(renderers.at(-1)!.camera!);
  return [(point.x + 1) * viewportWidth / 2, (1 - point.y) * viewportHeight / 2] as const;
}

function cardScreenBounds(home: ReturnType<typeof homeFor>, object: THREE.Object3D = home.anchor) {
  const points = [-1, 1].flatMap(x => [-1, 1].map(y => {
    const point = object.localToWorld(new THREE.Vector3(x * MI_NOTE_CARD_WIDTH / 2, y * MI_NOTE_CARD_HEIGHT / 2, 0))
      .project(renderers.at(-1)!.camera!);
    return { x: (point.x + 1) * viewportWidth / 2, y: (1 - point.y) * viewportHeight / 2 };
  }));
  return {
    left: Math.min(...points.map(point => point.x)), right: Math.max(...points.map(point => point.x)),
    top: Math.min(...points.map(point => point.y)), bottom: Math.max(...points.map(point => point.y)),
  };
}

function cardGrabPosition(home: ReturnType<typeof homeFor>, index: 0 | 1) {
  const point = home.anchor.localToWorld(new THREE.Vector3((index === 0 ? -1 : 1) * MI_NOTE_CARD_WIDTH / 4, MI_NOTE_CARD_HEIGHT * 0.3, 0));
  point.project(renderers.at(-1)!.camera!);
  return [(point.x + 1) * viewportWidth / 2, (1 - point.y) * viewportHeight / 2] as const;
}

function packPose(model: TestModel) {
  return [model.group.rotation.x, model.group.rotation.y, model.group.rotation.z, model.group.position.y] as const;
}

function assertOpenFold(model: TestModel) {
  const halfDeficit = THREE.MathUtils.degToRad(2.5);
  assert.equal(model.phase, 1);
  assert.ok(Math.abs(model.left.rotation.y - halfDeficit) < 1e-10);
  assert.ok(Math.abs(model.right.rotation.y + halfDeficit) < 1e-10);
  assert.ok(Math.abs(model.left.position.x + model.right.position.x) < 1e-10);
  assert.equal(model.left.position.z, model.right.position.z);
  assert.equal(model.book.position.x, 0);
}

function assertSquareOpen(model: TestModel) {
  assertOpenFold(model);
  assert.ok(packPose(model).every(value => value === 0));
  assert.ok(model.group.scale.equals(new THREE.Vector3(1, 1, 1)));
}

function assertGentleFloat(model: TestModel) {
  const [pitch, yaw, roll, height] = packPose(model);
  assert.ok(Math.abs(pitch) <= 0.055);
  assert.ok(Math.abs(yaw) <= 0.12);
  assert.ok(Math.abs(roll) <= 0.016);
  assert.ok(Math.abs(height) <= 0.037);
  assert.equal(model.group.position.x, 0);
  assert.equal(model.group.position.z, 0);
  assert.equal(frames.size, 1);
}

function assertCalmOpen(model: TestModel) {
  const [pitch, yaw, roll, height] = packPose(model);
  assertOpenFold(model);
  assert.ok(pitch >= -0.016 && pitch <= -0.008);
  assert.equal(yaw, 0);
  assert.equal(roll, 0);
  assert.ok(Math.abs(height) <= 0.0185);
  assert.equal(model.group.position.x, 0);
  assert.equal(model.group.position.z, 0);
  assert.ok(model.group.scale.equals(new THREE.Vector3(1, 1, 1)));
  assert.equal(frames.size, 1);
}

function advanceSmoothly(model: TestModel, count = 80) {
  for (let frame = 0; frame < count; frame += 1) {
    const before = packPose(model);
    advanceFrame(16.67);
    packPose(model).forEach((value, axis) => {
      assert.ok(Math.abs(value - before[axis]) < [0.014, 0.026, 0.004, 0.007][axis]);
    });
  }
}

function cardLayout(home: ReturnType<typeof homeFor>) {
  const mesh = home.anchor.children.find(child => child instanceof THREE.Mesh);
  assert.ok(mesh instanceof THREE.Mesh);
  return { mesh, geometry: mesh.geometry, material: mesh.material };
}

function assertCardAlignment(card: ReturnType<typeof cardLayout>, _camera: THREE.PerspectiveCamera) {
  assert.equal(card.mesh.geometry, card.geometry);
  assert.equal(card.mesh.material, card.material);
  const positions = card.geometry.attributes.position;
  const uvs = card.geometry.attributes.uv;
  for (let index = 0; index < positions.count; index += 1) {
    assert.ok(Math.abs(uvs.getX(index) - (positions.getX(index) / MI_NOTE_CARD_WIDTH + 0.5)) < 1e-6);
    assert.ok(Math.abs(uvs.getY(index) - (positions.getY(index) / MI_NOTE_CARD_HEIGHT + 0.5)) < 1e-6);
  }
  assert.equal(card.mesh.visible, true);
  assert.equal(card.material.depthTest, true);
  assert.equal(card.material.depthWrite, true);
}

function assertRendererViewport(run: ReturnType<typeof harness>, renderer: FakeWebGLRenderer) {
  assert.equal(renderer.options.alpha, true);
  assert.equal(renderer.options.antialias, true);
  assert.equal(renderer.options.powerPreference, undefined);
  assert.deepEqual(renderer.sizeChanges.at(-1), {
    width: viewportWidth,
    height: viewportHeight,
    pixelRatio: Math.min(window.devicePixelRatio, run.state.selectedCard === null ? 2 : 3),
  });
  assert.equal(renderer.camera!.aspect, viewportWidth / viewportHeight);
  const projection = renderer.camera!.projectionMatrix.elements;
  assert.ok(Math.abs(projection[0] - projection[5] / renderer.camera!.aspect) < 1e-8);
  assert.equal(run.view.container.querySelectorAll('canvas').length, 1);
}

function assertInspectionFits(anchor: THREE.Object3D, camera: THREE.PerspectiveCamera) {
  const lower = new THREE.Vector3(-MI_NOTE_CARD_WIDTH / 2, -MI_NOTE_CARD_HEIGHT / 2, 0)
    .applyMatrix4(anchor.matrixWorld).project(camera);
  const upper = new THREE.Vector3(MI_NOTE_CARD_WIDTH / 2, MI_NOTE_CARD_HEIGHT / 2, 0)
    .applyMatrix4(anchor.matrixWorld).project(camera);
  const width = (upper.x - lower.x) / 2;
  const height = (upper.y - lower.y) / 2;
  assert.ok(width <= 0.72 + 1e-8 && height <= 0.66 + 1e-8);
  assert.ok(Math.abs(width - 0.72) < 1e-8 || Math.abs(height - 0.66) < 1e-8);
  assert.ok(Math.abs(upper.x + lower.x) < 1e-8 && Math.abs(upper.y + lower.y) < 1e-8);
}

test('a sealed pack gently floats on both covers while outer flips still finish', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness();
  await makeReady();
  const model = models[0];
  assertGentleFloat(model);
  const front = packPose(model);
  advanceFrames(20);
  assertGentleFloat(model);
  assert.ok(packPose(model).every((value, index) => value !== front[index]));

  act(() => run.controls.current!.navigate(1));
  advanceFrames();
  assert.equal(run.state.folderPose, 2);
  assert.equal(model.phase, 2);
  assert.equal(model.flipRoot.rotation.y, 0);
  assertGentleFloat(model);
  const back = packPose(model);
  advanceFrames(20);
  assertGentleFloat(model);
  assert.ok(packPose(model).every((value, index) => value !== back[index]));
  assert.equal(run.state.taps, 0);
});

test('idle rotation drifts to both sides of neutral instead of leaning toward the initial render pose', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness();
  await makeReady();
  const model = models[0];
  const minimum = [Infinity, Infinity, Infinity];
  const maximum = [-Infinity, -Infinity, -Infinity];
  for (let frame = 0; frame < 360; frame += 1) {
    advanceFrame();
    assertGentleFloat(model);
    packPose(model).slice(0, 3).forEach((value, index) => {
      minimum[index] = Math.min(minimum[index], value);
      maximum[index] = Math.max(maximum[index], value);
    });
  }
  for (let axis = 0; axis < 3; axis += 1) {
    assert.ok(minimum[axis] < -0.01);
    assert.ok(maximum[axis] > 0.01);
  }
  assert.equal(run.state.taps, 0);
});

test('hover begins at the static render angle without quickly steering toward neutral', () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  harness();
  const model = models[0];
  advanceFrame(16.67);
  const start = packPose(model);
  for (const [axis, angle] of [0.055, -0.12, -0.016].entries()) {
    assert.ok(Math.abs(start[axis] - angle) < 0.00001);
  }
  advanceFrames(4);
  packPose(model).slice(0, 3).forEach((angle, axis) => {
    assert.ok(Math.abs(angle - start[axis]) < 0.0005);
  });
});

test('touch hover and secondary pointers avoid picking while touch taps still activate once', async (t) => {
  const run = harness();
  await makeReady();
  const pointer = pointerControls(run);
  const picking = t.mock.method(THREE.Raycaster.prototype, 'intersectObjects');
  for (const type of ['pointerenter', 'pointermove', 'pointerup']) {
    pointer.dispatch(type, 450, 350, 'touch');
    pointer.dispatch(type, 450, 350, 'mouse', { isPrimary: false });
  }
  assert.equal(picking.mock.callCount(), 0);
  pointer.tap('touch');
  assert.equal(picking.mock.callCount(), 1);
  assert.equal(run.state.taps, 1);
  assert.equal(run.count('activate'), 1);
});

test('mouse hover shares cursor picking, tilts the pack, and settles on leaving', async (t) => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  const model = models[0];
  const picking = t.mock.method(THREE.Raycaster.prototype, 'intersectObjects');
  pointer.dispatch('pointerenter', 520, 200);
  assert.equal(pointer.host.style.cursor, 'pointer');
  assert.equal(picking.mock.callCount(), 1);
  pointer.dispatch('pointermove', 530, 210);
  assert.equal(picking.mock.callCount(), 2);
  advanceFrames(25);
  assert.ok(model.group.rotation.x > 0.04);
  assert.ok(model.group.rotation.y < -0.01);
  pointer.dispatch('pointermove', 0, 0);
  assert.equal(pointer.host.style.cursor, 'pointer');
  pointer.dispatch('pointerleave', 0, 0);
  advanceFrames(80);
  assertCalmOpen(model);
});

test('pen hover retains cursor feedback without tilting the pack', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  pointer.dispatch('pointerenter', 520, 200, 'pen');
  assert.equal(pointer.host.style.cursor, 'pointer');
  advanceFrames(25);
  assertCalmOpen(models[0]);
  pointer.dispatch('pointermove', 0, 0, 'pen');
  assert.equal(pointer.host.style.cursor, 'pointer');
});

test('a slow preview handoff preserves the initial pose and resumes floating without changing the camera or scale', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness(createMiNoteRevealState(), true, undefined, { previewVisible: true });
  advanceFrame();
  const model = models[0];
  const initialPose = packPose(model);
  const camera = renderers[0].camera!;
  const cameraPosition = camera.position.toArray();
  const projection = camera.projectionMatrix.toArray();
  time += 30000;
  await makeReady();
  assert.deepEqual(packPose(model), initialPose);
  assert.deepEqual(initialPose.slice(0, 3), [0.055, -0.12, -0.016]);
  assert.deepEqual(camera.position.toArray(), cameraPosition);
  assert.deepEqual(camera.projectionMatrix.toArray(), projection);
  act(() => run.setPreviewVisible(false));
  advanceFrames(10);
  assert.notDeepEqual(packPose(model), initialPose);
  assert.deepEqual(camera.position.toArray(), cameraPosition);
  assert.deepEqual(camera.projectionMatrix.toArray(), projection);
  assert.deepEqual(model.group.scale.toArray(), [1, 1, 1]);
});

test('closing before opening finishes continues gently from the visible pose', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness();
  await makeReady();
  const model = models[0];
  act(() => { for (let count = 0; count < 4; count += 1) run.controls.current!.activate(); });
  advanceFrames();
  act(() => run.controls.current!.activate());
  advanceFrames(10);
  assert.ok(model.phase > 0.99 && model.phase < 1);
  const before = packPose(model);
  act(() => run.controls.current!.activate());
  assert.deepEqual(packPose(model), before);
  advanceSmoothly(model, 12);
  assert.ok(model.phase < 0.2);
  advanceFrames();
  assert.equal(model.phase, 0);
  assertGentleFloat(model);
});

test('opening keeps a calmer float while stickers flutter and either cover restores the full motion', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness();
  await makeReady();
  const model = models[0];
  act(() => { for (let count = 0; count < 4; count += 1) run.controls.current!.activate(); });
  advanceFrames();
  assert.equal(run.state.stage, 'interactive');
  act(() => run.controls.current!.activate());
  advanceFrame();
  assert.ok(model.phase > 0 && model.phase < 1);
  advanceSmoothly(model);
  assertCalmOpen(model);
  const updates = model.sealUpdates.length;
  const openMatrix = model.group.matrixWorld.clone();
  advanceFrames(40);
  assertCalmOpen(model);
  assert.ok(!model.group.matrixWorld.equals(openMatrix));
  assert.equal(model.sealUpdates.length, updates + 40);

  for (const direction of [1, -1] as const) {
    const before = packPose(model);
    act(() => run.controls.current!.navigate(direction));
    assert.deepEqual(packPose(model), before);
    advanceSmoothly(model);
    assert.equal(model.phase, direction === 1 ? 2 : 0);
    assertGentleFloat(model);
    act(() => run.controls.current!.activate());
    advanceSmoothly(model);
    assertCalmOpen(model);
  }
});

test('open idle bobs slowly with a small forward lean and no sideways tilt', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const model = models[0];
  let previousHeight = model.group.position.y;
  let minimumHeight = Infinity;
  let maximumHeight = -Infinity;
  let minimumPitch = Infinity;
  let maximumPitch = -Infinity;
  const rises: number[] = [];
  for (let frame = 0; frame < 900; frame += 1) {
    advanceFrame();
    assertCalmOpen(model);
    const { y: height } = model.group.position;
    const { x: pitch } = model.group.rotation;
    minimumHeight = Math.min(minimumHeight, height);
    maximumHeight = Math.max(maximumHeight, height);
    minimumPitch = Math.min(minimumPitch, pitch);
    maximumPitch = Math.max(maximumPitch, pitch);
    if (previousHeight < 0 && height >= 0) rises.push(time);
    previousHeight = height;
  }
  assert.ok(minimumHeight < -0.018 && maximumHeight > 0.018);
  assert.ok(minimumPitch < -0.0158 && maximumPitch > -0.0082);
  assert.ok(rises.length >= 3);
  rises.slice(1).forEach((rise, index) => assert.ok(rise - rises[index] >= 12_800 && rise - rises[index] <= 13_000));
});

test('rapid open and close reversals finish in the latest calmly floating open pose', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4 });
  await makeReady();
  const model = models[0];
  act(() => run.controls.current!.activate());
  advanceFrames(2);
  assert.ok(model.phase > 0 && model.phase < 1);
  act(() => run.controls.current!.navigate(-1));
  advanceFrame();
  act(() => run.controls.current!.activate());
  advanceSmoothly(model);
  assertCalmOpen(model);

  act(() => run.controls.current!.navigate(1));
  advanceFrames(2);
  assert.ok(model.phase > 1 && model.phase < 2);
  act(() => run.controls.current!.activate());
  advanceSmoothly(model);
  assertCalmOpen(model);
  assert.equal(run.state.folderPose, 1);
});

for (const folderPose of [0, 1] as const) {
  test(`pointer manipulation pauses ${folderPose === 1 ? 'open' : 'closed'} idle and resumes the same motion phase`, async () => {
    setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
    const run = harness(folderPose === 1 ? { ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose } : undefined);
    await makeReady();
    const before = packPose(models[0]);
    advanceFrame(16.67);
    advanceFrames(9);
    const expected = packPose(models[0]);

    run.reset();
    await makeReady();
    const model = models[1];
    assert.deepEqual(packPose(model), before);
    const pointer = pointerControls(run);
    pointer.dispatch('pointerdown');
    advanceFrame();
    assert.deepEqual(packPose(model), before);
    assert.equal(frames.size, 0);
    time += 10_000;
    pointer.dispatch('pointercancel');
    advanceFrames(10);
    packPose(model).forEach((value, index) => assert.ok(Math.abs(value - expected[index]) < 1e-12));
    if (folderPose === 1) assertCalmOpen(model);
    else assertGentleFloat(model);
  });

  test(`hidden tabs pause ${folderPose === 1 ? 'open' : 'closed'} floating without advancing its phase and unmount cancels stale callbacks`, async () => {
    setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
    const run = harness(folderPose === 1 ? { ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose } : undefined);
    await makeReady();
    const before = packPose(models[0]);
    advanceFrame(16.67);
    advanceFrames(9);
    const expected = packPose(models[0]);

    run.reset();
    await makeReady();
    const model = models[1];
    const staleFrames = [...frames.values()];
    act(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new window.Event('visibilitychange'));
      time += 10_000;
      staleFrames.forEach(callback => callback(time));
    });
    assert.equal(frames.size, 0);
    assert.deepEqual(packPose(model), before);
    act(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      document.dispatchEvent(new window.Event('visibilitychange'));
    });
    advanceFrames(10);
    packPose(model).forEach((value, index) => assert.ok(Math.abs(value - expected[index]) < 1e-12));
    if (folderPose === 1) assertCalmOpen(model);
    else assertGentleFloat(model);
    const unmountedPose = packPose(model);
    const pending = [...frames.values()];
    run.view.unmount();
    act(() => pending.forEach(callback => callback(time + 1000)));
    assert.equal(frames.size, 0);
    assert.deepEqual(packPose(model), unmountedPose);
  });
}

test('live reduced motion neutralizes both poses and re-enabling motion resumes open idle', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4 });
  await makeReady();
  const model = models[0];
  act(() => setMediaQueryMatches('(prefers-reduced-motion: reduce)', true));
  settle();
  assert.ok(packPose(model).every(value => value === 0));
  act(() => run.controls.current!.activate());
  settle();
  assertSquareOpen(model);

  act(() => setMediaQueryMatches('(prefers-reduced-motion: reduce)', false));
  advanceFrames();
  assertCalmOpen(model);
  const openPose = packPose(model);
  advanceFrames(20);
  assert.notDeepEqual(packPose(model), openPose);
  act(() => setMediaQueryMatches('(prefers-reduced-motion: reduce)', true));
  settle();
  assertSquareOpen(model);
  act(() => setMediaQueryMatches('(prefers-reduced-motion: reduce)', false));
  advanceFrames();
  assertCalmOpen(model);
  act(() => run.controls.current!.navigate(1));
  advanceFrames();
  assertGentleFloat(model);
  act(() => setMediaQueryMatches('(prefers-reduced-motion: reduce)', true));
  settle();
  assert.equal(model.phase, 2);
  assert.ok(packPose(model).every(value => value === 0));
});

test('viewport changes preserve card layout and projection in the folder and after inspection', async () => {
  const run = harness();
  await makeReady();
  const model = models[0];
  const renderer = renderers[0];
  const homes = [homeFor(model, 0), homeFor(model, 1)];
  const cards = homes.map(cardLayout);
  const sizes = [[574, 831], [319, 700], [1440, 420], [900, 700]] as const;
  const openCameraPositions = new Map<number, THREE.Vector3>();
  const assertLayout = () => {
    assertRendererViewport(run, renderer);
    cards.forEach(card => assertCardAlignment(card, renderer.camera!));
    assert.deepEqual(models, [model]);
    assert.deepEqual(renderers, [renderer]);
  };

  for (const [width, height] of sizes) {
    resizeViewport(width, height);
    assertLayout();
    homes.forEach(assertHome);
  }
  act(() => { for (let count = 0; count < 4; count += 1) run.controls.current!.activate(); });
  settle();
  time += 500;
  act(() => run.controls.current!.activate());
  settle();
  assert.equal(model.phase, 1);
  for (const [width, height] of sizes) {
    resizeViewport(width, height);
    assertLayout();
    homes.forEach(assertHome);
    openCameraPositions.set(width, renderer.camera!.position.clone());
  }

  for (const index of [0, 1] as const) {
    act(() => run.controls.current!.selectCard(index));
    settle();
    assert.equal(run.state.cardStage, 'inspecting');
    assert.equal(cards[index].mesh.parent, homes[index].anchor);
    for (const [width, height] of sizes) {
      resizeViewport(width, height);
      assertLayout();
      assert.ok(renderer.camera!.position.equals(openCameraPositions.get(width)!));
      assertInspectionFits(homes[index].anchor, renderer.camera!);
    }
    act(() => run.controls.current!.returnCard());
    settle();
    assert.equal(run.state.cardStage, 'pocket');
    homes.forEach(assertHome);
    assertLayout();
  }
  assert.deepEqual(run.errors, []);
});

test('resizing during card transitions preserves close-up framing and the original pocket', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const home = homeFor(models[0], 0);
  const camera = renderers[0].camera!;
  const assertInFrontOfPocket = () => {
    const pocketNormal = new THREE.Vector3(0, 0, 1).applyQuaternion(home.parent.getWorldQuaternion(new THREE.Quaternion()));
    const pocketDepth = home.parent.localToWorld(home.position.clone()).dot(pocketNormal);
    assert.ok(home.anchor.getWorldPosition(new THREE.Vector3()).dot(pocketNormal) >= pocketDepth - 1e-8, 'Resizing must not push the card behind its moving pocket');
  };
  act(() => run.controls.current!.selectCard(0));
  for (let count = 0; home.anchor.parent === home.parent && count < 80; count += 1) advanceFrame();
  assert.equal(run.state.cardStage, 'lifting');
  assert.notEqual(home.anchor.parent, home.parent);
  advanceFrames(6);
  act(() => {
    viewportWidth = 319;
    viewportHeight = 700;
    observers.forEach(observer => observer.callback());
  });
  for (let count = 0; run.state.cardStage === 'lifting' && count < 80; count += 1) {
    advanceFrame(16.67);
    assertInFrontOfPocket();
  }
  advanceFrames();
  assert.equal(run.state.cardStage, 'inspecting');
  assertInspectionFits(home.anchor, camera);

  act(() => {
    viewportWidth = 1440;
    viewportHeight = 420;
    observers.forEach(observer => observer.callback());
  });
  for (let count = 0; frames.size && count < 80; count += 1) {
    advanceFrame();
    assertInspectionFits(home.anchor, camera);
  }
  assert.equal(frames.size, 1);
  act(() => run.controls.current!.returnCard());
  advanceFrames(2);
  act(() => {
    viewportWidth = 319;
    viewportHeight = 700;
    observers.forEach(observer => observer.callback());
  });
  for (let count = 0; run.state.cardStage === 'returning' && count < 80; count += 1) {
    advanceFrame(16.67);
    assertInFrontOfPocket();
  }
  assert.equal(run.state.cardStage, 'pocket');
  assertHome(home);
});

for (const reducedMotion of [false, true]) {
  for (const firstCard of [0, 1] as const) {
    test(`alternating cards from ${firstCard} keeps the moving card above its neighbor with ${reducedMotion ? 'reduced' : 'normal'} motion`, async () => {
      setMediaQueryMatches('(prefers-reduced-motion: reduce)', reducedMotion);
      const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
      await makeReady();
      const homes = [homeFor(models[0], 0), homeFor(models[0], 1)];
      const cards = homes.map(cardLayout);
      const camera = renderers[0].camera!;
      const assertLayers = (index: 0 | 1) => {
        cards.forEach((card, cardIndex) => {
          assert.equal(card.mesh.parent, homes[cardIndex].anchor);
          assert.equal(card.mesh.material.depthTest, true);
          assertCardAlignment(card, camera);
        });
        assertHome(homes[index === 0 ? 1 : 0]);
      };

      for (const index of [firstCard, firstCard === 0 ? 1 : 0, firstCard, firstCard === 0 ? 1 : 0] as const) {
        act(() => run.controls.current!.selectCard(index));
        for (let frame = 0; run.state.cardStage === 'lifting' && frame < 200; frame += 1) {
          advanceFrame(17);
          assertLayers(index);
        }
        assert.equal(run.state.cardStage, 'inspecting');
        if (reducedMotion) settle();
        else advanceFrames();
        assertLayers(index);
        act(() => run.controls.current!.returnCard());
        for (let frame = 0; currentState(run).cardStage === 'returning' && frame < 80; frame += 1) {
          advanceFrame(17);
          assertLayers(index);
        }
        assert.equal(run.state.cardStage, 'pocket');
        homes.forEach(assertHome);
      }
      assert.equal(run.count('card-lifted'), 4);
      assert.equal(run.count('card-returned'), 4);
    });
  }
}

test('without ResizeObserver rotating the pack updates the viewport and preserves its state', async t => {
  const observer = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver')!;
  t.after(() => { Object.defineProperty(globalThis, 'ResizeObserver', observer); });
  Reflect.deleteProperty(globalThis, 'ResizeObserver');
  const run = harness();
  await makeReady();
  const state = run.state;
  const renderer = renderers[0];
  const rotate = () => {
    [viewportWidth, viewportHeight] = [viewportHeight, viewportWidth];
    act(() => { window.dispatchEvent(new window.Event('resize')); });
  };
  rotate();
  settle();
  assertRendererViewport(run, renderer);
  assert.equal(run.state, state);
  const sizes = renderer.sizeChanges.length;
  run.view.unmount();
  rotate();
  assert.equal(renderer.sizeChanges.length, sizes);
});

test('unchanged resize notifications preserve an idle viewer without redundant renderer updates', async () => {
  const run = harness();
  await makeReady();
  const renderer = renderers[0];
  const state = run.state;
  const originalSizes = [...renderer.sizeChanges];

  act(() => observers.forEach(observer => observer.callback()));
  assert.equal(frames.size, 0);
  assert.deepEqual(renderer.sizeChanges, originalSizes);

  resizeViewport(574, 831);
  assert.equal(renderer.sizeChanges.length, originalSizes.length + 1);
  assertRendererViewport(run, renderer);

  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
  resizeViewport(574, 831);
  assert.equal(renderer.pixelRatio, 2);
  assert.equal(renderer.sizeChanges.length, originalSizes.length + 2);
  assertRendererViewport(run, renderer);
  const resizedSizes = [...renderer.sizeChanges];
  act(() => observers.forEach(observer => observer.callback()));
  assert.equal(frames.size, 0);
  assert.deepEqual(renderer.sizeChanges, resizedSizes);
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 3 });
  act(() => observers.forEach(observer => observer.callback()));
  assert.equal(frames.size, 0);
  assert.deepEqual(renderer.sizeChanges, resizedSizes);
  assert.equal(run.state, state);
  assert.equal(models.length, 1);
  assert.equal(renderers.length, 1);
});

for (const devicePixelRatio of [2.3, 4]) {
  test(`selected cards render at native density up to 3x and restore overview density at ${devicePixelRatio}x`, async () => {
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: devicePixelRatio });
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const renderer = renderers[0];
    assert.equal(renderer.pixelRatio, 2);
    const originalSizeChanges = renderer.sizeChanges.length;
    const projection = renderer.camera!.projectionMatrix.clone();

    act(() => run.controls.current!.selectCard(0));
    advanceFrame(16);
    assert.equal(run.state.cardStage, 'lifting');
    assert.equal(renderer.pixelRatio, Math.min(devicePixelRatio, 3));
    assert.equal(renderer.sizeChanges.length, originalSizeChanges + 1);
    assert.ok(renderer.camera!.projectionMatrix.equals(projection));
    assertRendererViewport(run, renderer);
    settle();
    assert.equal(run.state.cardStage, 'inspecting');
    assert.equal(renderer.sizeChanges.length, originalSizeChanges + 1);

    act(() => observers.forEach(observer => observer.callback()));
    assert.equal(frames.size, 0);
    assert.equal(renderer.sizeChanges.length, originalSizeChanges + 1);
    resizeViewport(574, 831);
    assert.equal(renderer.sizeChanges.length, originalSizeChanges + 2);
    assertRendererViewport(run, renderer);
    act(() => observers.forEach(observer => observer.callback()));
    assert.equal(frames.size, 0);
    assert.equal(renderer.sizeChanges.length, originalSizeChanges + 2);

    act(() => run.controls.current!.returnCard());
    advanceFrame(16);
    assert.equal(run.state.cardStage, 'returning');
    assert.equal(renderer.pixelRatio, Math.min(devicePixelRatio, 3));
    assert.equal(renderer.sizeChanges.length, originalSizeChanges + 2);
    settle();
    assert.equal(run.state.cardStage, 'pocket');
    assert.equal(renderer.pixelRatio, 2);
    assert.equal(renderer.sizeChanges.length, originalSizeChanges + 3);
    assertRendererViewport(run, renderer);
    assert.equal(models.length, 1);
    assert.equal(renderers.length, 1);
  });
}

test('sealed pack sparkles appear only for accepted pointer taps and fade while floating continues', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness();
  await makeReady();
  const pointer = pointerControls(run);
  const sparkles = tapSparkles();
  assert.equal(sparkles.visible, false);
  assert.equal(sparkles.geometry.drawRange.count, 0);

  act(() => run.controls.current!.activate());
  advanceFrames();
  assert.equal(run.state.taps, 1);
  assert.equal(sparkles.visible, false);
  pointer.tap('mouse', 0, 0);
  pointer.dispatch('pointerdown');
  pointer.dispatch('pointermove', viewportWidth / 2, viewportHeight / 2 + 30);
  pointer.dispatch('pointerup', viewportWidth / 2, viewportHeight / 2 + 30);
  pointer.dispatch('pointerdown');
  pointer.dispatch('pointercancel');
  advanceFrames();
  assert.equal(run.state.taps, 1);
  assert.equal(sparkles.geometry.drawRange.count, 0);

  pointer.tap();
  advanceFrame();
  assert.equal(run.state.taps, 2);
  assert.equal(sparkles.visible, true);
  assert.ok(sparkles.geometry.drawRange.count > 0);
  advanceFrames();
  assert.equal(sparkles.visible, false);
  assert.equal(sparkles.geometry.drawRange.count, 0);

  pointer.tap('touch');
  advanceFrame();
  assert.equal(run.state.taps, 3);
  assert.equal(sparkles.visible, true);
  assert.equal(tapSparkles(), sparkles);
  advanceFrames();
  assert.equal(sparkles.visible, false);
  assert.equal(frames.size, 1);
});

test('live packs keep a bounded recoil on every mouse and touch tap while assigned cards are loading', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness(undefined, true, undefined, { inventoryReveal: true, cardsAvailable: false });
  await makeReady();
  const model = models[0];
  const pointer = pointerControls(run);
  let fourthTapScale = 1;
  for (let count = 1; count <= 20; count += 1) {
    pointer.tap(count % 2 ? 'mouse' : 'touch');
    advanceFrame();
    assert.equal(run.state.taps, count);
    assert.equal(run.state.stage, 'sealed');
    assert.equal(model.sealStarts, 0);
    assert.ok(model.group.scale.x < 1 && model.group.scale.x > 0.96);
    if (count === 4) fourthTapScale = model.group.scale.x;
    if (count > 4) assert.ok(Math.abs(model.group.scale.x - fourthTapScale) < 1e-8);
    assert.equal(tapSparkles().visible, true);
    advanceFrames();
    assert.equal(model.group.scale.x, 1);
  }
  assert.deepEqual(sounds, Array(20).fill('folderTap'));
});

for (const pointerType of ['mouse', 'touch']) {
  for (const mode of ['wip', 'inventory', 'inventory-loading'] as const) {
    for (const distance of [80, 200]) {
      test(`${mode} accepts an immediate ${pointerType} tap while a rotation drag ${distance === 80 ? 'rolls back' : 'completes'}`, async () => {
        setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
        const run = harness(undefined, true, undefined, {
          inventoryReveal: mode !== 'wip', cardsAvailable: mode !== 'inventory-loading',
        });
        await makeReady();
        const model = models[0];
        const pointer = pointerControls(run);
        pointer.dispatch('pointerdown', 450, 350, pointerType);
        pointer.dispatch('pointermove', 450 + distance, 350, pointerType);
        advanceFrame(16.67);
        assert.notEqual(model.flipRoot.rotation.y, 0);
        pointer.dispatch('pointerup', 450 + distance, 350, pointerType);
        assert.equal(run.count('activate'), 0);
        assert.equal(run.state.taps, 0);

        pointer.tap(pointerType);
        assert.equal(run.count('activate'), 1);
        assert.equal(run.state.taps, 1);
        advanceFrame(16.67);
        assert.notEqual(model.flipRoot.rotation.y, 0);
        assert.equal(tapSparkles().visible, true);
        assert.ok(model.group.scale.x < 1);
        assert.deepEqual(sounds, ['folderDragStart', 'folderDragEnd', 'folderTap']);
        advanceFrames();
        assert.equal(model.flipRoot.rotation.y, 0);
        assert.equal(model.phase, distance === 80 ? 0 : 2);
        assert.equal(run.state.folderPose, model.phase);
        assert.equal(run.state.stage, 'sealed');
      });
    }
  }

  test(`an unmoved ${pointerType} press and tap preserve rotation settling frame for frame`, async () => {
    setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
    const trajectories: number[][] = [];
    for (const press of [false, true]) {
      time = 1000;
      const run = harness();
      await makeReady();
      const model = models.at(-1)!;
      const pointer = pointerControls(run);
      pointer.dispatch('pointerdown', 450, 350, pointerType);
      pointer.dispatch('pointermove', 650, 350, pointerType);
      advanceFrame(16.67);
      pointer.dispatch('pointerup', 650, 350, pointerType);
      advanceFrame(16.67);
      const trajectory: number[] = [];
      if (press) pointer.dispatch('pointerdown', 450, 350, pointerType);
      for (let frame = 0; frame < 12; frame += 1) {
        if (press && frame === 3) pointer.dispatch('pointerup', 450, 350, pointerType);
        advanceFrame(16.67);
        trajectory.push(model.flipRoot.rotation.y, model.phase);
      }
      assert.equal(run.state.taps, press ? 1 : 0);
      trajectories.push(trajectory);
      run.view.unmount();
    }
    assert.deepEqual(trajectories[1], trajectories[0]);
  });

  test(`an immediate interactive ${pointerType} tap opens the folder after its rotation settles`, async () => {
    setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4 });
    await makeReady();
    const model = models[0];
    const pointer = pointerControls(run);
    pointer.dispatch('pointerdown', 450, 350, pointerType);
    pointer.dispatch('pointermove', 650, 350, pointerType);
    advanceFrame(16.67);
    pointer.dispatch('pointerup', 650, 350, pointerType);
    assert.equal(run.count('activate'), 0);
    pointer.tap(pointerType);
    assert.equal(run.count('activate'), 1);
    assert.equal(run.state.folderPose, 1);
    assert.notEqual(model.flipRoot.rotation.y, 0);
    advanceFrames();
    assert.equal(run.state.folderPose, 1);
    assert.equal(model.flipRoot.rotation.y, 0);
    assertOpenFold(model);
    assert.deepEqual(sounds, ['folderDragStart', 'folderDragEnd', 'folderOpen']);
  });

  test(`a ${pointerType} movement can re-grab a settling rotation without activating the pack`, async () => {
    setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
    const run = harness();
    await makeReady();
    const model = models[0];
    const pointer = pointerControls(run);
    pointer.dispatch('pointerdown', 450, 350, pointerType);
    pointer.dispatch('pointermove', 650, 350, pointerType);
    advanceFrame(16.67);
    pointer.dispatch('pointerup', 650, 350, pointerType);
    advanceFrame(16.67);
    assert.equal(model.phase, 2);
    pointer.dispatch('pointerdown', 450, 350, pointerType);
    pointer.dispatch('pointermove', 270, 350, pointerType);
    advanceFrame(16.67);
    assert.equal(model.phase, 0);
    const heldAngle = model.flipRoot.rotation.y;
    advanceFrames(3);
    assert.equal(model.flipRoot.rotation.y, heldAngle);
    pointer.dispatch('pointerup', 270, 350, pointerType);
    advanceFrames();
    assert.equal(run.count('activate'), 0);
    assert.equal(run.state.taps, 0);
    assert.equal(run.state.folderPose, 0);
    assert.equal(model.phase, 0);
    assert.equal(model.flipRoot.rotation.y, 0);
    assert.deepEqual(sounds, ['folderDragStart', 'folderDragEnd', 'folderDragStart', 'folderDragEnd']);
  });
}

for (const inventoryReveal of [false, true]) {
  test(`${inventoryReveal ? 'inventory' : 'wip'} can peel on the final tap before rotation settles without losing its back pose`, async () => {
    setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
    const run = harness({ ...createMiNoteRevealState(), taps: inventoryReveal ? 2 : 3 }, true, undefined, { inventoryReveal });
    await makeReady();
    const model = models[0];
    const pointer = pointerControls(run);
    pointer.dispatch('pointerdown', 450, 350);
    pointer.dispatch('pointermove', 650, 350);
    advanceFrame(16.67);
    pointer.dispatch('pointerup', 650, 350);
    pointer.tap();
    assert.equal(run.count('activate'), 1);
    assert.equal(run.state.stage, 'seal-peeling');
    advanceFrame(16.67);
    assert.equal(model.sealStarts, 1);
    assert.notEqual(model.flipRoot.rotation.y, 0);
    advanceFrames();
    assert.equal(run.state.stage, 'interactive');
    assert.equal(run.state.folderPose, 2);
    assert.equal(model.phase, 2);
    assert.equal(model.flipRoot.rotation.y, 0);
    assert.equal(sounds.filter(sound => sound === 'stickerUnseal').length, 1);
  });
}

for (const inventoryReveal of [false, true]) {
  for (const pointerType of ['mouse', 'touch']) {
    for (const folderPose of [0, 2] as const) {
      test(`${inventoryReveal ? 'inventory' : 'wip'} ${pointerType} taps hit cover ${folderPose} until 500ms after peeling starts`, async () => {
        setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
        const run = harness({ ...createMiNoteRevealState(), taps: inventoryReveal ? 2 : 3, folderPose }, true, undefined, { inventoryReveal });
        await makeReady();
        const model = models[0];
        const pointer = pointerControls(run);
        pointer.tap(pointerType);
        assert.equal(run.state.stage, 'seal-peeling');
        assert.equal(model.sealStarts, 0);

        pointer.tap(pointerType);
        assert.equal(run.state.stage, 'seal-peeling');
        assert.equal(run.state.folderPose, folderPose);
        assert.equal(run.count('activate'), 1);
        assert.equal(run.state.taps, inventoryReveal ? 3 : 4);
        assert.equal(pointer.captured.size, 0);
        advanceFrame(16.67);
        assert.equal(model.sealStarts, 1);
        assert.equal(model.phase, folderPose);
        assert.equal(run.count('seal-finished'), 0);
        assert.equal(sounds.filter(sound => sound === 'folderTap').length, 2);
        assert.equal(tapSparkles().visible, true);

        advanceFrames(9);
        advanceFrame(49);
        assert.equal(run.state.stage, 'interactive');
        pointer.tap(pointerType);
        assert.equal(run.state.folderPose, folderPose);
        assert.equal(run.count('activate'), 1);
        assert.equal(run.state.taps, inventoryReveal ? 3 : 4);
        assert.equal(sounds.filter(sound => sound === 'folderTap').length, 3);
        advanceFrame(1);
        assert.equal(tapSparkles().visible, true);
        assert.ok(tapSparkles().geometry.drawRange.count > 0);
        assert.equal(run.state.folderPose, folderPose);

        pointer.tap(pointerType);
        assert.equal(run.state.folderPose, 1);
        assert.equal(run.count('activate'), 2);
        advanceFrames();
        assert.equal(run.state.stage, 'interactive');
        assert.equal(model.phase, 1);
        assert.equal(run.count('seal-finished'), 1);
        assert.equal(model.sealStarts, 1);
        assert.equal(sounds.filter(sound => sound === 'stickerUnseal').length, 1);
        assert.equal(sounds.filter(sound => sound === 'folderOpen').length, 1);
      });

      test(`${inventoryReveal ? 'inventory' : 'wip'} ${pointerType} drag opens cover ${folderPose} while its sticker peels`, async () => {
        setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
        const run = harness({ ...createMiNoteRevealState(), taps: inventoryReveal ? 2 : 3, folderPose }, true, undefined, { inventoryReveal });
        await makeReady();
        const model = models[0];
        const pointer = pointerControls(run);
        pointer.tap(pointerType);
        advanceFrame(16.67);
        const endX = folderPose === 0 ? 190 : 710;
        pointer.dispatch('pointerdown', 450, 350, pointerType);
        pointer.dispatch('pointermove', endX, 350, pointerType);
        advanceFrame(16.67);
        assert.equal(run.state.stage, 'seal-peeling');
        assert.ok(model.phase > 0 && model.phase < 2);
        assert.equal(model.flipRoot.rotation.y, 0);
        pointer.dispatch('pointerup', endX, 350, pointerType);
        assert.equal(run.state.folderPose, 1);
        assert.equal(run.count('activate'), 1);
        assert.equal(pointer.captured.size, 0);
        advanceFrames();
        assert.equal(run.state.stage, 'interactive');
        assert.equal(model.phase, 1);
        assert.equal(run.count('seal-finished'), 1);
        assert.equal(model.sealStarts, 1);
        assert.equal(sounds.filter(sound => sound === 'folderDragStart').length, 1);
        assert.equal(sounds.filter(sound => sound === 'folderDragEnd').length, 1);
      });
    }
  }
}

test('tap feedback during unsealing adds particles, a pack hit, and the sealed tap sound without advancing the reveal', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), stage: 'seal-peeling', taps: 4 });
  const model = models[0];
  await act(async () => { model.resolveReady(); await model.ready; });
  advanceFrame(16.67);
  const pointer = pointerControls(run);
  const sparkles = tapSparkles();
  assert.equal(model.group.scale.x, 1);
  assert.equal(sparkles.visible, false);
  assert.deepEqual(sounds, ['stickerUnseal']);

  pointer.tap();
  advanceFrame(16.67);

  assert.equal(run.state.folderPose, 0);
  assert.equal(run.state.taps, 4);
  assert.equal(run.count('activate'), 0);
  assert.equal(model.sealStarts, 1);
  assert.ok(model.group.scale.x < 1);
  assert.equal(sparkles.visible, true);
  assert.ok(sparkles.geometry.drawRange.count > 0);
  assert.deepEqual(sounds, ['stickerUnseal', 'folderTap']);
});

test('reduced motion preserves the 500ms hit window and sound without particles or pack recoil', async () => {
  const run = harness({ ...createMiNoteRevealState(), taps: 3 });
  await makeReady();
  const model = models[0];
  const pointer = pointerControls(run);
  pointer.tap();
  advanceFrame(16);
  const sealStartedAt = time;
  settle();
  assert.equal(run.state.stage, 'interactive');
  pointer.tap();
  settle();
  assert.equal(run.state.folderPose, 0);
  assert.equal(model.group.scale.x, 1);
  assert.equal(tapSparkles().visible, false);
  assert.equal(tapSparkles().geometry.drawRange.count, 0);
  assert.equal(frames.size, 0);

  time = sealStartedAt + 499;
  pointer.tap();
  assert.equal(run.state.folderPose, 0);
  assert.equal(run.state.taps, 4);
  assert.equal(run.count('activate'), 1);
  assert.equal(sounds.filter(sound => sound === 'folderTap').length, 3);

  time += 1;
  pointer.tap();
  assert.equal(run.state.folderPose, 1);
  assert.equal(run.count('activate'), 2);
  settle();
  assert.equal(model.phase, 1);
  assert.equal(sounds.filter(sound => sound === 'folderOpen').length, 1);
  assert.equal(sounds.filter(sound => sound === 'stickerUnseal').length, 1);
});

test('the initial tap window leaves closing and card actions available after an immediate opening drag', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), taps: 3 });
  await makeReady();
  const pointer = pointerControls(run);
  pointer.tap();
  advanceFrame(16.67);
  pointer.dispatch('pointerdown', 450, 350);
  pointer.dispatch('pointermove', 190, 350);
  pointer.dispatch('pointerup', 190, 350);
  assert.equal(run.state.folderPose, 1);
  act(() => run.controls.current!.activate());
  assert.equal(run.state.folderPose, 0);
  act(() => run.controls.current!.activate());
  assert.equal(run.state.folderPose, 0);
  assert.equal(run.count('activate'), 2);
  act(() => run.controls.current!.selectCard(0));
  assert.equal(run.state.folderPose, 1);
  assert.equal(run.state.selectedCard, 0);
  act(() => run.controls.current!.returnCard());
  assert.equal(run.state.cardStage, 'returning');
  assert.equal(run.count('activate'), 2);
});

for (const pointerType of ['mouse', 'touch']) {
  test(`rapid ${pointerType} taps reverse opening during the peel without restarting or losing completion`, async () => {
    setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
    const run = harness({ ...createMiNoteRevealState(), taps: 3 });
    await makeReady();
    const model = models[0];
    model.sealDuration = 1;
    const pointer = pointerControls(run);
    pointer.tap(pointerType);
    advanceFrame(16.67);
    advanceFrames(10);
    for (const pose of [1, 0, 1, 0, 1]) {
      pointer.tap(pointerType);
      assert.equal(run.state.folderPose, pose);
      advanceFrame(16.67);
      assert.equal(run.state.stage, 'seal-peeling');
      assert.ok(Number.isFinite(model.phase));
      assert.equal(model.sealStarts, 1);
      assert.equal(run.count('seal-finished'), 0);
    }
    advanceFrames();
    assert.equal(run.state.stage, 'interactive');
    assert.equal(run.state.folderPose, 1);
    assert.equal(model.phase, 1);
    assert.equal(model.sealStarts, 1);
    assert.equal(run.count('seal-finished'), 1);
    assert.equal(sounds.filter(sound => sound === 'stickerUnseal').length, 1);
    assert.equal(sounds.filter(sound => sound === 'folderOpen').length, 3);
    assert.equal(sounds.filter(sound => sound === 'folderClose').length, 2);
  });

  test(`${pointerType} cannot open a peeling folder before asset readiness is reported`, async () => {
    setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
    const run = harness({ ...createMiNoteRevealState(), taps: 3 });
    advanceFrames();
    const model = models[0];
    const pointer = pointerControls(run);
    pointer.tap(pointerType);
    assert.equal(run.state.stage, 'seal-peeling');
    assert.equal(run.state.ready, false);

    pointer.tap(pointerType);
    pointer.dispatch('pointerdown', 450, 350, pointerType);
    pointer.dispatch('pointermove', 190, 350, pointerType);
    pointer.dispatch('pointerup', 190, 350, pointerType);
    assert.equal(run.count('activate'), 1);
    assert.equal(run.state.folderPose, 0);
    assert.equal(model.phase, 0);
    assert.equal(pointer.captured.size, 0);

    await act(async () => { model.resolveReady(); await model.ready; });
    advanceFrame(16.67);
    assert.equal(run.state.ready, true);
    assert.equal(run.state.stage, 'seal-peeling');
    pointer.tap(pointerType);
    assert.equal(run.count('activate'), 1);
    assert.equal(run.state.folderPose, 0);
    assert.equal(sounds.filter(sound => sound === 'folderTap').length, 3);
    advanceFrames(10);
    pointer.tap(pointerType);
    assert.equal(run.count('activate'), 2);
    assert.equal(run.state.folderPose, 1);
    advanceFrames();
    assert.equal(run.state.stage, 'interactive');
    assert.equal(model.phase, 1);
    assert.equal(model.sealStarts, 1);
    assert.equal(run.count('seal-finished'), 1);
  });
}

test('card selection during the peel opens the folder and preserves the selection when peeling finishes', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), taps: 2 }, true, undefined, { inventoryReveal: true });
  await makeReady();
  const model = models[0];
  act(() => run.controls.current!.activate());
  act(() => run.controls.current!.selectCard(1));
  assert.equal(run.state.stage, 'seal-peeling');
  assert.equal(run.state.folderPose, 1);
  assert.equal(run.state.selectedCard, 1);
  assert.equal(run.state.cardStage, 'lifting');
  advanceFrame(16.67);
  assert.equal(model.sealStarts, 1);
  advanceFrames();
  assert.equal(run.state.stage, 'interactive');
  assert.equal(run.state.folderPose, 1);
  assert.equal(run.state.selectedCard, 1);
  assert.equal(run.state.cardStage, 'inspecting');
  assert.equal(run.count('seal-finished'), 1);
  assert.equal(run.count('card-lifted'), 1);
  assert.equal(models.length, 1);
  assert.equal(renderers.length, 1);
  assert.equal(surfaces.length, 2);
});

test('demo taps play one hit each, the peel plays once, and click toggles use folder sounds', async () => {
  const run = harness();
  await makeReady();
  assert.equal(soundPreloads, 1);
  assert.deepEqual(sounds, []);
  const pointer = pointerControls(run);
  for (const type of ['mouse', 'touch', 'mouse']) {
    pointer.tap(type);
    settle();
  }
  act(() => run.controls.current!.activate());
  settle();
  assert.deepEqual(sounds, ['folderTap', 'folderTap', 'folderTap', 'folderTap', 'stickerUnseal']);
  assert.equal(soundUnlocks, 4);
  assert.equal(run.state.stage, 'interactive');
  time += 500;
  act(() => run.controls.current!.activate());
  settle();
  assert.equal(sounds.at(-1), 'folderOpen');
  act(() => run.controls.current!.activate());
  settle();
  assert.equal(sounds.at(-1), 'folderClose');
  assert.equal(sounds.filter(sound => sound === 'stickerUnseal').length, 1);
});

test('inventory peeling plays its third tap together with the unseal sound', async () => {
  const run = harness(undefined, true, undefined, { inventoryReveal: true });
  await makeReady();
  for (let tap = 0; tap < 3; tap += 1) {
    act(() => run.controls.current!.activate());
    settle();
  }
  assert.equal(run.state.stage, 'interactive');
  assert.deepEqual(sounds, ['folderTap', 'folderTap', 'folderTap', 'stickerUnseal']);
});

test('folder drags use their own sounds, navigation stays silent, and card reversals each play once', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  pointer.dispatch('pointerdown');
  pointer.dispatch('pointermove', viewportWidth / 2 + 260, viewportHeight / 2);
  pointer.dispatch('pointerup', viewportWidth / 2 + 260, viewportHeight / 2);
  advanceFrames();
  assert.equal(run.state.folderPose, 0);
  act(() => run.controls.current!.navigate(1));
  advanceFrames();
  assert.equal(run.state.folderPose, 1);
  assert.deepEqual(sounds, ['folderDragStart', 'folderDragEnd']);
  sounds.length = 0;
  act(() => run.controls.current!.selectCard(0));
  advanceFrames(3);
  assert.deepEqual(sounds, ['cardPullout']);
  act(() => run.controls.current!.returnCard());
  advanceFrame(12);
  assert.deepEqual(sounds, ['cardPullout', 'cardPutback']);
  act(() => run.controls.current!.selectCard(0));
  advanceFrames();
  assert.deepEqual(sounds, ['cardPullout', 'cardPutback', 'cardPullout']);
  assert.equal(run.state.cardStage, 'inspecting');
  act(() => run.controls.current!.escape());
  advanceFrames();
  assert.deepEqual(sounds, ['cardPullout', 'cardPutback', 'cardPullout', 'cardPutback']);
  act(() => run.controls.current!.escape());
  advanceFrames();
  assert.equal(run.state.folderPose, 0);
  assert.equal(sounds.length, 4);
});

for (const pointerType of ['mouse', 'touch']) {
  test(`${pointerType} folder dragging sounds once at the motion threshold and once on release`, async () => {
    const run = harness();
    await makeReady();
    const pointer = pointerControls(run);
    pointer.dispatch('pointerdown', 450, 350, pointerType);
    pointer.dispatch('pointermove', 453, 350, pointerType);
    assert.deepEqual(sounds, []);
    pointer.dispatch('pointermove', 465, 350, pointerType);
    assert.deepEqual(sounds, ['folderDragStart']);
    pointer.dispatch('pointermove', 540, 350, pointerType);
    assert.equal(sounds.length, 1);
    pointer.dispatch('pointerup', 550, 350, pointerType);
    pointer.dispatch('lostpointercapture', 550, 350, pointerType);
    settle();
    assert.deepEqual(sounds, ['folderDragStart', 'folderDragEnd']);
    assert.equal(run.state.taps, 0);
  });
}

for (const cancellation of ['pointercancel', 'lostpointercapture', 'blur']) {
  test(`a started folder drag ends its sound once on ${cancellation}`, async () => {
    const run = harness();
    await makeReady();
    const pointer = pointerControls(run);
    pointer.dispatch('pointerdown');
    pointer.dispatch('pointermove', 530, 350);
    assert.deepEqual(sounds, ['folderDragStart']);
    if (cancellation === 'blur') act(() => window.dispatchEvent(new window.Event('blur')));
    else pointer.dispatch(cancellation, 530, 350);
    pointer.dispatch('lostpointercapture', 530, 350);
    settle();
    assert.deepEqual(sounds, ['folderDragStart', 'folderDragEnd']);
  });
}

test('delayed drag sounds are invalidated by release and subsequent drags', async () => {
  deferredSounds.add('folderDragStart');
  deferredSounds.add('folderDragEnd');
  const run = harness();
  await makeReady();
  const pointer = pointerControls(run);
  pointer.dispatch('pointerdown');
  pointer.dispatch('pointermove', 530, 350);
  const firstStart = pendingSounds[0];
  assert.equal(firstStart.isActive(), true);
  pointer.dispatch('pointerup', 530, 350);
  const firstEnd = pendingSounds[1];
  assert.equal(firstStart.isActive(), false);
  assert.equal(firstEnd.isActive(), true);
  settle();
  pointer.dispatch('pointerdown');
  pointer.dispatch('pointermove', 540, 350);
  assert.equal(firstStart.isActive(), false);
  assert.equal(firstEnd.isActive(), false);
  assert.equal(pendingSounds[2].isActive(), true);
  pointer.dispatch('pointercancel', 540, 350);
  assert.equal(pendingSounds[2].isActive(), false);
  assert.equal(pendingSounds[3].isActive(), true);
});

test('background gestures and card tilting do not play folder drag sounds', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  pointer.dispatch('pointerdown', 0, 0);
  pointer.dispatch('pointermove', 100, 0);
  pointer.dispatch('pointerup', 100, 0);
  settle();
  assert.deepEqual(sounds, []);
  act(() => run.controls.current!.selectCard(0));
  settle();
  pointer.dispatch('pointerdown');
  pointer.dispatch('pointermove', 530, 350);
  pointer.dispatch('pointerup', 530, 350);
  settle();
  assert.deepEqual(sounds, ['cardPullout']);
});

test('rejected activation, pointer cancellation, and blocked interactions produce no sounds', async () => {
  const run = harness(undefined, true, undefined, { rejectActivation: true });
  await makeReady();
  const pointer = pointerControls(run);
  pointer.tap();
  settle();
  assert.equal(run.state.taps, 0);
  assert.deepEqual(sounds, []);
  pointer.dispatch('pointerdown');
  pointer.dispatch('pointercancel');
  settle();
  assert.deepEqual(sounds, []);
  run.view.unmount();
  const blocked = harness(undefined, false);
  await makeReady();
  act(() => blocked.controls.current!.activate());
  pointerControls(blocked).tap();
  settle();
  assert.deepEqual(sounds, []);
});

test('the final sealed tap sparkles fade after peeling finishes and later folder taps stay clear', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), taps: 3 });
  await makeReady();
  const pointer = pointerControls(run);
  const sparkles = tapSparkles();
  pointer.tap();
  advanceFrame();
  assert.equal(run.state.stage, 'seal-peeling');
  assert.equal(sparkles.visible, true);

  for (let count = 0; currentState(run).stage !== 'interactive' && count < 40; count += 1) advanceFrame();
  assert.equal(run.state.stage, 'interactive');
  assert.equal(sparkles.visible, true);
  advanceFrames(20);
  assert.equal(sparkles.visible, false);
  assert.equal(sparkles.geometry.drawRange.count, 0);

  pointer.tap();
  advanceFrame();
  assert.equal(run.state.folderPose, 1);
  assert.equal(sparkles.visible, false);
  assert.equal(sparkles.geometry.drawRange.count, 0);
});

test('sparkles honor reduced motion, clear while hidden, and dispose their resources on unmount', async () => {
  const run = harness();
  await makeReady();
  const pointer = pointerControls(run);
  const sparkles = tapSparkles();
  pointer.tap();
  settle();
  assert.equal(run.state.taps, 1);
  assert.equal(sparkles.visible, false);

  act(() => setMediaQueryMatches('(prefers-reduced-motion: reduce)', false));
  pointer.tap();
  advanceFrame();
  assert.equal(sparkles.visible, true);
  act(() => setMediaQueryMatches('(prefers-reduced-motion: reduce)', true));
  settle();
  assert.equal(sparkles.visible, false);
  assert.equal(sparkles.geometry.drawRange.count, 0);

  act(() => setMediaQueryMatches('(prefers-reduced-motion: reduce)', false));
  pointer.tap('touch');
  advanceFrame();
  assert.equal(sparkles.visible, true);
  act(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new window.Event('visibilitychange'));
  });
  assert.equal(frames.size, 0);
  assert.equal(sparkles.visible, false);
  act(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new window.Event('visibilitychange'));
  });
  advanceFrames();
  assert.equal(sparkles.geometry.drawRange.count, 0);

  let geometryDisposals = 0;
  let materialDisposals = 0;
  sparkles.geometry.addEventListener('dispose', () => { geometryDisposals += 1; });
  const materials = Array.isArray(sparkles.material) ? sparkles.material : [sparkles.material];
  materials.forEach(material => material.addEventListener('dispose', () => { materialDisposals += 1; }));
  run.view.unmount();
  assert.equal(geometryDisposals, 1);
  assert.equal(materialDisposals, materials.length);
  assert.equal(frames.size, 0);
});

test('live finish tuning preserves sealed pack floating without rebuilding it', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness();
  await makeReady();
  const model = models[0];
  const renderer = renderers[0];
  const state = run.state;
  const readyChanges = [...run.readyChanges];
  const updatesBefore = model.sealEffectSettings.length;
  const settings: MiNoteStickerEffectSettings = { ...DEFAULT_MI_NOTE_STICKER_EFFECT_SETTINGS, width: 0.045, outerness: 0.6, strength: 0.85 };

  run.setEffectSettings(settings);

  assert.equal(models.length, 1);
  assert.equal(renderers.length, 1);
  assert.equal(models[0], model);
  assert.equal(renderers[0], renderer);
  assert.equal(model.disposed, false);
  assert.equal(renderer.disposed, false);
  assert.equal(run.state, state);
  assert.deepEqual(run.readyChanges, readyChanges);
  assert.equal(model.sealEffectSettings.length, updatesBefore + 1);
  assert.deepEqual(model.sealEffectSettings.at(-1), settings);
  assert.equal(frames.size, 1);
  advanceFrame();
  assert.equal(frames.size, 1);
  assert.equal(model.sealStarts, 0);
  assert.equal(model.sealUpdates.length, 0);
});

test('omitted layout props retain the raised position and Blush size through rendering', async () => {
  const run = harness(undefined, true, { star: MI_NOTE_PACK_STARS[0] });
  const model = models[0];
  assert.equal(model.sealVerticalPosition, 0.485);
  assert.equal(model.sealSizeScale, 1.13);
  await makeReady();
  assert.equal(model.sealVerticalPosition, 0.485);
  assert.equal(model.sealSizeScale, 1.13);
  run.setInspectSticker(true);
  settle();
  assert.equal(model.sealVerticalPosition, 0.485);
  assert.equal(model.sealSizeScale, 1.13);
  assert.equal(models.length, 1);
});

test('live star layout changes preserve floating and the viewer resources and state', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness();
  await makeReady();
  const model = models[0];
  const renderer = renderers[0];
  const state = run.state;
  const readyChanges = [...run.readyChanges];
  assert.equal(model.sealVerticalPosition, 0.5);
  assert.equal(model.sealSizeScale, 1);

  run.setVerticalPosition(0.3);
  assert.equal(frames.size, 1);
  advanceFrame();
  assert.equal(frames.size, 1);
  assert.equal(model.sealVerticalPosition, 0.3);
  assert.equal(model.sealSizeScale, 1);

  run.setSizeScale(1.4);
  assert.equal(frames.size, 1);
  advanceFrame();
  assert.equal(frames.size, 1);
  assert.equal(model.sealVerticalPosition, 0.3);
  assert.equal(model.sealSizeScale, 1.4);
  assert.deepEqual(models, [model]);
  assert.deepEqual(renderers, [renderer]);
  assert.equal(run.state, state);
  assert.deepEqual(run.readyChanges, readyChanges);
  assert.equal(model.sealStarts, 0);
  assert.equal(model.sealUpdates.length, 0);

  run.reset();
  assert.equal(models[1].sealVerticalPosition, 0.3);
  assert.equal(models[1].sealSizeScale, 1.4);
  await makeReady();
});

test('live finish tuning preserves the peeled state and ongoing flutter in the same viewer', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness();
  await makeReady();
  const model = models[0];
  const renderer = renderers[0];
  act(() => { for (let count = 0; count < 4; count += 1) run.controls.current!.activate(); });
  for (let count = 0; run.state.stage !== 'interactive' && count < 40; count += 1) advanceFrame();
  assert.equal(run.state.stage, 'interactive');
  const state = run.state;
  const before = model.sealUpdates.at(-1)!;
  const readyChanges = [...run.readyChanges];
  const settings: MiNoteStickerEffectSettings = { ...DEFAULT_MI_NOTE_STICKER_EFFECT_SETTINGS, width: 0.025, outerness: 0.35, hue: 0.4, shine: 0.5 };

  run.setEffectSettings(settings);
  advanceFrame();

  assert.equal(models.length, 1);
  assert.equal(renderers.length, 1);
  assert.equal(models[0], model);
  assert.equal(renderers[0], renderer);
  assert.equal(run.state, state);
  assert.deepEqual(run.readyChanges, readyChanges);
  assert.deepEqual(model.sealEffectSettings.at(-1), settings);
  assert.equal(model.sealStarts, 1);
  assert.equal(run.count('seal-finished'), 1);
  assert.ok(model.sealUpdates.at(-1)!.elapsed > before.elapsed);
  assert.equal(model.sealUpdates.at(-1)!.reduced, false);
  assert.equal(frames.size, 1);
});

test('sticker close-up smoothly focuses the existing camera and restores the normal framing', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness();
  await makeReady();
  const model = models[0];
  const renderer = renderers[0];
  const camera = renderer.camera!;
  const originalPosition = camera.position.clone();
  const state = run.state;
  const closeZ = 0.03 + 0.9 / (2 * Math.tan(THREE.MathUtils.degToRad(17)));

  run.setInspectSticker(true);
  advanceFrame();

  assert.ok(camera.position.x > 0 && camera.position.x < 0.6);
  assert.ok(camera.position.z < originalPosition.z && camera.position.z > closeZ);
  advanceFrames();
  assert.equal(camera.position.x, 0.6);
  assert.equal(camera.position.y, 0.05);
  assert.ok(Math.abs(camera.position.z - closeZ) < 1e-8);
  assert.equal(models.length, 1);
  assert.equal(renderers.length, 1);
  assert.equal(models[0], model);
  assert.equal(renderers[0], renderer);
  assert.equal(run.state, state);
  assert.equal(model.sealStarts, 0);

  run.setInspectSticker(false);
  advanceFrames();

  assert.ok(camera.position.equals(originalPosition));
  assert.equal(run.state, state);
  assert.equal(models.length, 1);
  assert.equal(renderers.length, 1);
});

test('narrow sticker close-up yields to card inspection and resumes after the card returns', async () => {
  viewportWidth = 319;
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const camera = renderers[0].camera!;
  const closeZ = 0.03 + (0.72 / (319 / 700)) / (2 * Math.tan(THREE.MathUtils.degToRad(17)));
  run.setInspectSticker(true);
  settle();
  assert.equal(camera.position.x, 0.6);
  assert.equal(camera.position.y, 0.05);
  assert.ok(Math.abs(camera.position.z - closeZ) < 1e-8);

  act(() => run.controls.current!.selectCard(0));
  settle();
  assert.equal(run.state.cardStage, 'inspecting');
  assert.equal(camera.position.x, 0);
  assert.equal(camera.position.y, 0);
  assert.ok(camera.position.z > closeZ);
  assert.equal(models.length, 1);
  assert.equal(renderers.length, 1);

  act(() => run.controls.current!.returnCard());
  settle();
  assert.equal(run.state.selectedCard, null);
  assert.equal(camera.position.x, 0.6);
  assert.equal(camera.position.y, 0.05);
  assert.ok(Math.abs(camera.position.z - closeZ) < 1e-8);
  assert.equal(models.length, 1);
  assert.equal(renderers.length, 1);
});

test('reduced motion unseals once and returns a selected card to its original pocket once', async () => {
  const run = harness();
  const model = models[0];
  const home = homeFor(model, 0);
  await makeReady();
  act(() => { for (let count = 0; count < 4; count += 1) run.controls.current!.activate(); });
  settle();
  assert.equal(run.state.stage, 'interactive');
  assert.equal(model.phase, 0);
  assert.equal(model.sealStarts, 1);
  assert.ok(model.sealUpdates.length > 0);
  assert.ok(model.sealUpdates.every(update => update.reduced));
  assert.equal(run.count('seal-finished'), 1);

  time += 500;
  act(() => run.controls.current!.activate());
  settle();
  assert.equal(model.phase, 1);
  act(() => run.controls.current!.navigate(1));
  settle();
  assert.equal(model.phase, 2);
  act(() => run.controls.current!.selectCard(0));
  assert.equal(run.state.cardStage, 'lifting');
  assertHome(home);
  advanceFrame();
  assert.equal(model.phase, 1);
  assert.equal(home.anchor.parent, renderers[0].scene);
  settle();
  assert.equal(run.state.cardStage, 'inspecting');
  assert.equal(run.count('card-lifted'), 1);
  const inspection = home.anchor.position.clone();
  act(() => run.controls.current!.returnCard());
  advanceFrame();
  assert.ok(!home.anchor.position.equals(inspection), 'The card starts returning on its first frame');
  settle();
  assert.equal(run.state.cardStage, 'pocket');
  assert.equal(run.state.selectedCard, null);
  assert.equal(run.count('card-returned'), 1);
  assertHome(home);

  act(() => run.controls.current!.activate());
  settle();
  act(() => run.controls.current!.activate());
  settle();
  assert.equal(model.sealStarts, 1);
  assert.equal(run.count('seal-finished'), 1);
  assert.equal(run.count('card-lifted'), 1);
  assert.equal(run.count('card-returned'), 1);
  assert.deepEqual(run.errors, []);
});

test('peeled stickers keep fluttering on the closed pack until the next activation opens it', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness();
  const model = models[0];
  await makeReady();
  act(() => { for (let count = 0; count < 4; count += 1) run.controls.current!.activate(); });
  for (let count = 0; run.state.stage !== 'interactive' && count < 40; count += 1) advanceFrame();
  assert.equal(run.state.stage, 'interactive');
  assert.equal(model.sealStarts, 1);
  const updatesAtPeel = model.sealUpdates.length;
  for (let count = 0; count < 100; count += 1) advanceFrame();
  assert.equal(run.state.folderPose, 0);
  assert.equal(model.phase, 0);
  assert.equal(model.sealUpdates.length, updatesAtPeel + 100);
  assert.ok(model.sealUpdates.at(-1)!.elapsed > 5);
  assert.ok(model.sealUpdates.some(update => Math.abs(update.motion) > 0.01));
  assert.equal(run.count('seal-finished'), 1);
  assert.equal(frames.size, 1);

  act(() => run.controls.current!.activate());
  for (let count = 0; count < 60; count += 1) advanceFrame();
  assert.equal(model.phase, 1);
  act(() => run.controls.current!.navigate(1));
  for (let count = 0; count < 60; count += 1) advanceFrame();
  assert.equal(model.phase, 2);
  const updatesBeforeFlip = model.sealUpdates.length;
  act(() => run.controls.current!.navigate(1));
  for (let count = 0; count < 60; count += 1) advanceFrame();
  assert.equal(model.phase, 0);
  assert.ok(model.sealUpdates.slice(updatesBeforeFlip).some(update => Math.abs(update.motion) > 0.01));
  assert.equal(run.count('seal-finished'), 1);
  assert.equal(model.sealStarts, 1);
});

test('late readiness keeps the peeled pack closed on its back until the next activation', async () => {
  const run = harness({ ...createMiNoteRevealState(), folderPose: 2 });
  const model = models[0];
  act(() => { for (let count = 0; count < 4; count += 1) run.controls.current!.activate(); });
  settle();
  assert.equal(run.state.stage, 'unsealed');
  assert.equal(model.phase, 2);
  await makeReady();
  assert.equal(run.state.stage, 'interactive');
  assert.equal(run.state.folderPose, 2);
  assert.equal(model.phase, 2);
  time += 500;
  act(() => run.controls.current!.activate());
  settle();
  assert.equal(model.phase, 1);
  assert.equal(model.sealStarts, 1);
  assert.equal(run.count('seal-finished'), 1);
});

test('sticker flutter pauses while hidden and settles when reduced motion is enabled', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness();
  const model = models[0];
  await makeReady();
  act(() => { for (let count = 0; count < 4; count += 1) run.controls.current!.activate(); });
  for (let count = 0; count < 60; count += 1) advanceFrame();
  const beforeHidden = model.sealUpdates.at(-1)!;
  const updatesBeforeHidden = model.sealUpdates.length;
  const staleFrames = [...frames.values()];
  act(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new window.Event('visibilitychange'));
    time += 10_000;
    staleFrames.forEach(callback => callback(time));
  });
  assert.equal(frames.size, 0);
  assert.equal(model.sealUpdates.length, updatesBeforeHidden);
  act(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new window.Event('visibilitychange'));
  });
  advanceFrame();
  assert.ok(model.sealUpdates.at(-1)!.elapsed - beforeHidden.elapsed < 0.05);

  act(() => setMediaQueryMatches('(prefers-reduced-motion: reduce)', true));
  settle();
  assert.equal(model.sealUpdates.at(-1)!.reduced, true);
  assert.equal(run.count('seal-finished'), 1);
  act(() => setMediaQueryMatches('(prefers-reduced-motion: reduce)', false));
  advanceFrame();
  assert.equal(model.sealUpdates.at(-1)!.reduced, false);
  assert.equal(frames.size, 1);
  assert.equal(run.count('seal-finished'), 1);
});

test('sticker motion remains finite when animation frames share a timestamp', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness();
  await makeReady();
  act(() => { for (let count = 0; count < 4; count += 1) run.controls.current!.activate(); });
  advanceFrame();
  advanceFrame(0);
  assert.ok(models[0].sealUpdates.every(update => Number.isFinite(update.motion)));
});

test('narrow viewports leave room for the attached sticker beyond the open pack edge', async () => {
  viewportWidth = 319;
  const run = harness();
  await makeReady();
  act(() => { for (let count = 0; count < 4; count += 1) run.controls.current!.activate(); });
  settle();
  time += 500;
  act(() => run.controls.current!.activate());
  settle();
  assert.equal(models[0].phase, 1);
  const camera = renderers[0].camera!;
  const halfViewWidth = camera.position.z * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camera.aspect;
  assert.ok(halfViewWidth > MI_NOTE_LEAF_WIDTH + 0.32);
});

test('normal motion lifts either card immediately while the folder keeps floating and the close-up stays fixed', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const initial: MiNoteRevealState = { ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 };
  const run = harness(initial);
  const model = models[0];
  const homes = [homeFor(model, 0), homeFor(model, 1)];
  await makeReady();
  const camera = renderers[0].camera!;
  const openCameraPosition = camera.position.clone();
  for (const index of [1, 0] as const) {
    const home = homes[index];
    const neighbor = homes[index === 0 ? 1 : 0];
    const before = packPose(model);
    const advanceWithIdle = (elapsed = 16.67) => {
      const previousPose = packPose(model);
      const previousNeighbor = neighbor.anchor.matrixWorld.clone();
      advanceFrame(elapsed);
      assertCalmOpen(model);
      assert.notDeepEqual(packPose(model), previousPose);
      assert.ok(!neighbor.anchor.matrixWorld.equals(previousNeighbor));
      assert.ok(camera.position.equals(openCameraPosition));
      assertHome(neighbor);
    };
    const assertAlignedWithPocket = () => {
      const position = home.parent.worldToLocal(home.anchor.getWorldPosition(new THREE.Vector3()));
      const quaternion = home.parent.getWorldQuaternion(new THREE.Quaternion());
      assert.ok(Math.abs(position.x - home.position.x) < 1e-10);
      assert.ok(Math.abs(position.z - home.position.z) < 1e-10);
      assert.ok(position.y >= home.position.y);
      assert.ok(1 - Math.abs(home.anchor.getWorldQuaternion(new THREE.Quaternion()).dot(quaternion)) < 1e-10);
    };
    assert.ok(new THREE.Vector4(...before).length() > 0.001);
    act(() => run.controls.current!.selectCard(index));
    assert.deepEqual(packPose(model), before);
    advanceWithIdle();
    assert.equal(run.state.cardStage, 'lifting');
    assert.equal(home.anchor.parent, renderers[0].scene);
    assertAlignedWithPocket();
    assert.ok(home.parent.worldToLocal(home.anchor.getWorldPosition(new THREE.Vector3())).y > home.position.y);
    for (let count = 1; count < 26; count += 1) {
      advanceWithIdle();
      assert.equal(run.state.cardStage, 'lifting');
      if (count < 10) assertAlignedWithPocket();
    }
    advanceWithIdle();
    assert.equal(run.state.cardStage, 'inspecting');
    assertInspectionFits(home.anchor, camera);
    const inspection = home.anchor.matrixWorld.clone();
    run.setVerticalPosition(index === 1 ? 0.3 : 0.4);
    for (let count = 0; count < 60; count += 1) {
      advanceWithIdle();
      assert.ok(home.anchor.matrixWorld.equals(inspection));
    }

    act(() => run.controls.current!.returnCard());
    for (let count = 1; count <= 23; count += 1) {
      advanceWithIdle();
      assert.equal(run.state.cardStage, 'returning');
      if (count >= 15) assertAlignedWithPocket();
    }
    advanceWithIdle(16.58);
    assert.equal(run.state.cardStage, 'returning');
    assertAlignedWithPocket();
    const beforeReattachment = home.anchor.getWorldPosition(new THREE.Vector3());
    const movingPocket = home.parent.localToWorld(home.position.clone());
    assert.ok(beforeReattachment.distanceTo(movingPocket) < 0.0002);
    advanceWithIdle(0.02);
    assert.equal(run.state.cardStage, 'pocket');
    homes.forEach(assertHome);
    assert.ok(home.anchor.getWorldPosition(new THREE.Vector3()).distanceTo(beforeReattachment) < 0.0002);
    advanceWithIdle();
  }
  assert.equal(run.count('card-lifted'), 2);
  assert.equal(run.count('card-returned'), 2);

  act(() => run.controls.current!.selectCard(1));
  advanceFrame();
  const staleFrames = [...frames.values()];
  assert.ok(staleFrames.length);
  run.view.unmount();
  const callbacksBefore = [run.events.length, run.readyChanges.length, run.errors.length];
  act(() => staleFrames.forEach(callback => callback(time + 1000)));
  assert.deepEqual([run.events.length, run.readyChanges.length, run.errors.length], callbacksBefore);
  assert.equal(run.controls.current, null);
  homes.forEach(home => assert.equal(home.anchor.parent, null));
  assert.equal(model.disposed, true);
  assert.equal(run.count('card-lifted'), 2);
  assert.equal(run.count('card-returned'), 2);
});

for (const folderPose of [0, 2] as const) {
  for (const index of [0, 1] as const) {
    test(`card ${index} waits for cover ${folderPose} to open and returns to its tilted pocket without snapping`, async () => {
      setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
      const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose });
      await makeReady();
      const model = models[0];
      const home = homeFor(model, index);
      act(() => run.controls.current!.selectCard(index));
      advanceFrame(16.67);
      assert.equal(run.state.folderPose, 1);
      assert.equal(run.state.cardStage, 'lifting');
      assert.ok(Math.abs(model.phase - 1) > 0.015);
      assertHome(home);
      for (let count = 0; home.anchor.parent === home.parent && count < 80; count += 1) advanceFrame(16.67);
      assertOpenFold(model);
      assert.equal(home.anchor.parent, renderers[0].scene);
      const liftedPosition = home.parent.worldToLocal(home.anchor.getWorldPosition(new THREE.Vector3()));
      const pocketQuaternion = home.parent.getWorldQuaternion(new THREE.Quaternion());
      assert.ok(Math.abs(liftedPosition.x - home.position.x) < 1e-10);
      assert.ok(Math.abs(liftedPosition.z - home.position.z) < 1e-10);
      assert.ok(liftedPosition.y > home.position.y);
      assert.ok(home.anchor.getWorldQuaternion(new THREE.Quaternion()).angleTo(pocketQuaternion) < 1e-7);
      advanceFrames();
      assert.equal(run.state.cardStage, 'inspecting');
      assert.ok(home.anchor.quaternion.equals(new THREE.Quaternion()));
      assertInspectionFits(home.anchor, renderers[0].camera!);
      act(() => run.controls.current!.returnCard());
      for (let count = 0; count < 23; count += 1) advanceFrame(16.67);
      advanceFrame(16.58);
      assert.equal(run.state.cardStage, 'returning');
      const beforePosition = home.anchor.getWorldPosition(new THREE.Vector3());
      const beforeQuaternion = home.anchor.getWorldQuaternion(new THREE.Quaternion());
      assert.ok(beforePosition.distanceTo(home.parent.localToWorld(home.position.clone())) < 0.0002);
      assert.ok(beforeQuaternion.angleTo(home.parent.getWorldQuaternion(new THREE.Quaternion())) < 1e-7);
      advanceFrame(0.02);
      assert.equal(run.state.cardStage, 'pocket');
      assertHome(home);
      assertOpenFold(model);
      assert.ok(home.anchor.getWorldPosition(new THREE.Vector3()).distanceTo(beforePosition) < 0.0002);
      assert.ok(home.anchor.getWorldQuaternion(new THREE.Quaternion()).angleTo(beforeQuaternion) < 0.0002);
      assert.equal(run.count('card-lifted'), 1);
      assert.equal(run.count('card-returned'), 1);
    });
  }
}

test('reduced motion can stop and restart folder idle during inspection without moving the close-up', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const model = models[0];
  const home = homeFor(model, 0);
  act(() => run.controls.current!.selectCard(0));
  advanceFrames();
  assert.equal(run.state.cardStage, 'inspecting');
  const inspection = home.anchor.matrixWorld.clone();
  act(() => setMediaQueryMatches('(prefers-reduced-motion: reduce)', true));
  settle();
  assertSquareOpen(model);
  assert.ok(home.anchor.matrixWorld.equals(inspection));
  act(() => setMediaQueryMatches('(prefers-reduced-motion: reduce)', false));
  advanceFrames();
  assertCalmOpen(model);
  const floating = packPose(model);
  advanceFrames(20);
  assert.notDeepEqual(packPose(model), floating);
  assert.ok(home.anchor.matrixWorld.equals(inspection));
  act(() => setMediaQueryMatches('(prefers-reduced-motion: reduce)', true));
  settle();
  assertSquareOpen(model);
  act(() => run.controls.current!.returnCard());
  for (let count = 0; currentState(run).cardStage === 'returning' && count < 20; count += 1) {
    advanceFrame(16.67);
    assertSquareOpen(model);
  }
  assert.equal(run.state.cardStage, 'pocket');
  assertHome(home);
  settle();
  assertSquareOpen(model);
});

test('reset ignores readiness and animation callbacks belonging to the previous viewer', async () => {
  const run = harness();
  const previousModel = models[0];
  const staleFrames = [...frames.values()];
  run.reset();
  const currentModel = models[1];
  assert.notEqual(currentModel, previousModel);
  assert.equal(previousModel.disposed, true);
  const callbacksBefore = [run.events.length, run.readyChanges.length, run.errors.length];
  await act(async () => {
    previousModel.resolveReady();
    await previousModel.ready;
    staleFrames.forEach(callback => callback(time + 1000));
  });
  assert.deepEqual([run.events.length, run.readyChanges.length, run.errors.length], callbacksBefore);
  assert.equal(run.state.ready, false);
  assert.equal(run.state.taps, 0);
  await makeReady(currentModel);
  assert.equal(run.state.ready, true);
  assert.equal(run.readyChanges.filter(Boolean).length, 1);
  assert.deepEqual(run.errors, []);
});

test('mixed folder controls before a frame keep the rendered pose consistent with the latest state', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4 });
  await makeReady();

  act(() => run.controls.current!.navigate(1));
  assert.equal(run.state.folderPose, 1);
  act(() => run.controls.current!.activate());
  assert.equal(run.state.folderPose, 0);
  settle();
  assert.equal(models[0].phase, 0);

  act(() => run.controls.current!.activate());
  assert.equal(run.state.folderPose, 1);
  act(() => run.controls.current!.navigate(1));
  assert.equal(run.state.folderPose, 2);
  settle();
  assert.equal(models[0].phase, 2);
});

test('Escape exits after rendering fails without starting an impossible card return', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  act(() => run.controls.current!.selectCard(0));
  settle();
  assert.equal(run.state.cardStage, 'inspecting');

  act(() => renderers[0].domElement.dispatchEvent(new window.Event('webglcontextlost', { cancelable: true })));
  assert.equal(run.errors.length, 1);
  act(() => { assert.equal(run.controls.current!.escape(), false); });
  settle();
  assert.equal(run.count('return-card'), 0);
  assert.equal(run.state.cardStage, 'inspecting');
});

test('Escape exits when an asset failure disables interaction while opening is queued', () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'unsealed', taps: 4 }, false);
  settle();
  assert.equal(run.state.stage, 'unsealed');
  act(() => { assert.equal(run.controls.current!.escape(), false); });
  assert.deepEqual(run.events, []);
});

test('all three effects update the same GPU surfaces in the pocket, close-up and return', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const homes = [homeFor(models[0], 0), homeFor(models[0], 1)];
  const original = [...surfaces];
  const beforeUpdates = surfaces.map(surface => surface.updates);
  for (const effect of [DRIF_EFFECTS['swsh6-196'], CARD_NFT_2_NEUTRAL_CARD_EFFECT, DRIF_EFFECTS['swshp-SWSH179']]) {
    await act(async () => run.setCardEffect(effect));
    settle();
    assert.deepEqual(surfaces, original);
    assert.equal(renderers.length, 1);
    surfaces.forEach(surface => assert.equal(surface.effects.at(-1), effect));
    homes.forEach(assertHome);
  }
  surfaces.forEach((surface, index) => assert.ok(surface.updates > beforeUpdates[index]));
  act(() => run.controls.current!.selectCard(0));
  settle();
  run.setCardEffect(DRIF_EFFECTS['swsh6-196']);
  settle();
  assert.equal(run.state.cardStage, 'inspecting');
  assert.deepEqual(surfaces, original);
  act(() => run.controls.current!.returnCard());
  settle();
  homes.forEach(assertHome);
  surfaces.forEach(surface => assert.equal(surface.effects.at(-1), DRIF_EFFECTS['swsh6-196']));
});

test('GPU close-up drives the real material highlights toward the pointer for every effect', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  act(() => run.controls.current!.selectCard(0));
  advanceFrames();
  assert.equal(run.state.cardStage, 'inspecting');
  const uniforms = surfaces[0].material.uniforms;
  for (const effect of [DRIF_EFFECTS['swshp-SWSH179'], DRIF_EFFECTS['swsh6-196'], CARD_NFT_2_NEUTRAL_CARD_EFFECT]) {
    await act(async () => run.setCardEffect(effect));
    advanceFrames();
    for (const [x, y] of [[550, 350], [350, 350], [450, 250], [450, 450]]) {
      pointer.dispatch('pointermove', x, y);
      advanceFrames();
      const signX = Math.sign(x - viewportWidth / 2);
      const signY = Math.sign(y - viewportHeight / 2);
      if (signX) {
        assert.equal(Math.sign(uniforms.uPointer.value.x - 0.5), signX, `${effect.effectKey}: horizontal highlight`);
        assert.equal(Math.sign(uniforms.uBackground.value.x - 0.5), signX, `${effect.effectKey}: horizontal foil`);
      }
      if (signY) {
        assert.equal(Math.sign(uniforms.uPointer.value.y - 0.5), signY, `${effect.effectKey}: vertical highlight`);
        assert.equal(Math.sign(uniforms.uBackground.value.y - 0.5), signY, `${effect.effectKey}: vertical foil`);
      }
    }
  }
});

test('GPU close-up tilts with the pointer, ignores drags as taps, and settles after touch', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  const home = homeFor(models[0], 0);
  const card = cardLayout(home);
  act(() => run.controls.current!.selectCard(0));
  advanceFrames();
  pointer.dispatch('pointermove', 490, 300);
  advanceFrames();
  assert.notEqual(card.mesh.rotation.x, 0);
  assert.notEqual(card.mesh.rotation.y, 0);
  pointer.dispatch('pointerdown', 490, 300, 'touch');
  pointer.dispatch('pointermove', 530, 340, 'touch');
  advanceFrame();
  pointer.dispatch('pointerup', 530, 340, 'touch');
  advanceFrames();
  assert.equal(run.state.cardStage, 'inspecting');
  assert.equal(card.mesh.rotation.x, 0);
  assert.equal(card.mesh.rotation.y, 0);
  pointer.tap('touch');
  advanceFrames();
  assert.equal(run.state.cardStage, 'pocket');
  assertHome(home);
});

for (const reducedMotion of [false, true]) {
  for (const rate of [60, 120]) {
    for (const releaseImmediately of [false, true]) {
      test(`a fast pull ${releaseImmediately ? 'released before rendering' : 'held at full distance'} follows click timing at ${rate} Hz with ${reducedMotion ? 'reduced' : 'normal'} motion`, async () => {
        setMediaQueryMatches('(prefers-reduced-motion: reduce)', reducedMotion);
        const initialState = { ...createMiNoteRevealState(), stage: 'interactive' as const, ready: true, taps: 4, folderPose: 1 as const };
        const clicked = harness(initialState, true, undefined, { previewVisible: true });
        await makeReady();
        const clickHome = homeFor(models.at(-1)!, 0);
        const poses: { position: THREE.Vector3; quaternion: THREE.Quaternion; scale: THREE.Vector3 }[] = [];
        act(() => clicked.controls.current!.selectCard(0));
        for (let count = 0; clicked.state.cardStage === 'lifting' && count < 100; count += 1) {
          advanceFrame(1000 / rate);
          poses.push({ position: clickHome.anchor.position.clone(), quaternion: clickHome.anchor.quaternion.clone(), scale: clickHome.anchor.scale.clone() });
        }
        assert.equal(clicked.state.cardStage, 'inspecting');
        clicked.view.unmount();

        const dragged = harness(initialState, true, undefined, { previewVisible: true });
        await makeReady();
        const pointer = pointerControls(dragged);
        const home = homeFor(models.at(-1)!, 0);
        const [x, y] = cardGrabPosition(home, 0);
        pointer.dispatch('pointerdown', x, y, 'touch', { timeStamp: 1000 });
        pointer.dispatch('pointermove', x, y - 260, 'touch', { timeStamp: 1016 });
        if (releaseImmediately) pointer.dispatch('pointerup', x, y - 260, 'touch', { timeStamp: 1016 });
        assertHome(home);
        for (const [index, pose] of poses.entries()) {
          advanceFrame(1000 / rate);
          assert.ok(home.anchor.position.distanceTo(pose.position) < 1e-8, `Card position must follow click timing on frame ${index}`);
          assert.ok(home.anchor.quaternion.angleTo(pose.quaternion) < 1e-7);
          assert.ok(home.anchor.scale.distanceTo(pose.scale) < 1e-8);
          if (index < poses.length - 1) assert.equal(dragged.state.cardStage, 'lifting');
        }
        if (!releaseImmediately) {
          assert.equal(dragged.state.cardStage, 'lifting');
          assert.equal(dragged.count('card-lifted'), 0);
          pointer.dispatch('pointerup', x, y - 260, 'touch', { timeStamp: 2000 });
        }
        settle();
        assert.equal(dragged.state.cardStage, 'inspecting');
        assert.equal(dragged.count('card-lifted'), 1);
      });
    }
  }
}

for (const rate of [120, 240]) {
  test(`incremental pulls cannot finish before a click at ${rate} Hz with reduced motion`, async () => {
    const initialState = { ...createMiNoteRevealState(), stage: 'interactive' as const, ready: true, taps: 4, folderPose: 1 as const };
    const clicked = harness(initialState, true, undefined, { previewVisible: true });
    await makeReady();
    act(() => clicked.controls.current!.selectCard(0));
    let clickFrames = 0;
    while (clicked.state.cardStage === 'lifting' && clickFrames < 100) {
      advanceFrame(1000 / rate);
      clickFrames += 1;
    }
    assert.equal(clicked.state.cardStage, 'inspecting');
    clicked.view.unmount();

    const dragged = harness(initialState, true, undefined, { previewVisible: true });
    await makeReady();
    const pointer = pointerControls(dragged);
    const [x, y] = cardGrabPosition(homeFor(models.at(-1)!, 0), 0);
    const pixelsPerFrame = 16.8 * 120 / rate;
    const pullFrames = Math.ceil(210 / pixelsPerFrame);
    pointer.dispatch('pointerdown', x, y, 'touch');
    for (let frame = 1; frame <= pullFrames; frame += 1) {
      pointer.dispatch('pointermove', x, y - frame * pixelsPerFrame, 'touch');
      advanceFrame(1000 / rate);
    }
    pointer.dispatch('pointerup', x, y - pullFrames * pixelsPerFrame, 'touch');
    let dragFrames = pullFrames;
    while (dragged.state.cardStage === 'lifting' && dragFrames < 100) {
      advanceFrame(1000 / rate);
      dragFrames += 1;
    }
    assert.equal(dragged.state.cardStage, 'inspecting');
    assert.equal(dragged.count('card-lifted'), 1);
    assert.ok(dragFrames >= clickFrames, 'Resuming an idle drag must not grant extra animation time');
  });
}

test('a held pull stays idle and resumes without credit for the paused time', async () => {
  const initialState = { ...createMiNoteRevealState(), stage: 'interactive' as const, ready: true, taps: 4, folderPose: 1 as const };
  const clicked = harness(initialState, true, undefined, { previewVisible: true });
  await makeReady();
  const clickHome = homeFor(models.at(-1)!, 0);
  const clickStart = clickHome.anchor.getWorldPosition(new THREE.Vector3());
  act(() => clicked.controls.current!.selectCard(0));
  advanceFrame(16.67);
  const clickStep = clickHome.anchor.getWorldPosition(new THREE.Vector3()).distanceTo(clickStart);
  clicked.view.unmount();

  const dragged = harness(initialState, true, undefined, { previewVisible: true });
  await makeReady();
  const pointer = pointerControls(dragged);
  const home = homeFor(models.at(-1)!, 0);
  const [x, y] = cardGrabPosition(home, 0);
  pointer.dispatch('pointerdown', x, y, 'touch');
  pointer.dispatch('pointermove', x, y - 9, 'touch');
  settle();
  const heldPosition = home.anchor.getWorldPosition(new THREE.Vector3());
  time += 1000;
  assert.equal(frames.size, 0);
  pointer.dispatch('pointermove', x, y - 260, 'touch');
  advanceFrame(1000 / 120);
  const resumedStep = home.anchor.getWorldPosition(new THREE.Vector3()).distanceTo(heldPosition);
  assert.ok(resumedStep > 0 && resumedStep <= clickStep + 1e-8, 'Resuming may advance by at most one initial click frame');
  pointer.dispatch('pointerup', x, y - 260, 'touch');
  settle();
  assert.equal(dragged.state.cardStage, 'inspecting');
  assert.equal(dragged.count('card-lifted'), 1);
});

test('reversing a fast pull moves the card back before it catches up to the outward target', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 }, true, undefined, { previewVisible: true });
  await makeReady();
  const pointer = pointerControls(run);
  const home = homeFor(models[0], 0);
  const [x, y] = cardGrabPosition(home, 0);
  pointer.dispatch('pointerdown', x, y, 'touch', { timeStamp: 1000 });
  pointer.dispatch('pointermove', x, y - 260, 'touch', { timeStamp: 1016 });
  advanceFrame(1000 / 60);
  advanceFrame(1000 / 60);
  const raisedPosition = home.anchor.position.clone();
  pointer.dispatch('pointermove', x, y - 240, 'touch', { timeStamp: 1050 });
  advanceFrame(1000 / 60);
  assert.ok(home.anchor.position.y < raisedPosition.y);
  pointer.dispatch('pointerup', x, y - 240, 'touch', { timeStamp: 1100 });
  settle();
  assert.equal(run.state.cardStage, 'pocket');
  assert.equal(run.count('card-lifted'), 0);
  assertHome(home);
});

test('reversing upward follows the finger before the card catches up to its downward target', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 }, true, undefined, { previewVisible: true });
  await makeReady();
  const pointer = pointerControls(run);
  const home = homeFor(models[0], 0);
  const [x, y] = cardGrabPosition(home, 0);
  pointer.dispatch('pointerdown', x, y, 'touch', { timeStamp: 1000 });
  pointer.dispatch('pointermove', x, y - 260, 'touch', { timeStamp: 1016 });
  for (let count = 0; count < 8; count += 1) advanceFrame(1000 / 60);
  pointer.dispatch('pointermove', x, y, 'touch', { timeStamp: 1150 });
  advanceFrame(1000 / 60);
  const returningPosition = home.anchor.position.clone();
  pointer.dispatch('pointermove', x, y - 26, 'touch', { timeStamp: 1167 });
  advanceFrame(1000 / 60);
  assert.ok(home.anchor.position.y > returningPosition.y);
  pointer.dispatch('pointercancel', x, y - 26, 'touch', { timeStamp: 1200 });
  settle();
  assert.equal(run.state.cardStage, 'pocket');
  assertHome(home);
});

test('tiny reverse release jitter before rendering preserves a fast full pull', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 }, true, undefined, { previewVisible: true });
  await makeReady();
  const pointer = pointerControls(run);
  const home = homeFor(models[0], 0);
  const [x, y] = cardGrabPosition(home, 0);
  pointer.dispatch('pointerdown', x, y, 'touch', { timeStamp: 1000 });
  pointer.dispatch('pointermove', x, y - 260, 'touch', { timeStamp: 1016 });
  pointer.dispatch('pointerup', x, y - 258, 'touch', { timeStamp: 1020 });
  settle();
  assert.equal(run.state.cardStage, 'inspecting');
  assert.equal(run.count('card-lifted'), 1);
});

for (const pointerType of ['mouse', 'touch', 'pen']) {
  test(`${pointerType} pulls follow the full card path and stay reversible until release`, async () => {
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const index = pointerType === 'touch' ? 1 : 0;
    const homes = [homeFor(models[0], 0), homeFor(models[0], 1)];
    const home = homes[index];
    const originalSurfaces = [...surfaces];
    const originalRenderers = [...renderers];
    const [x, y] = cardGrabPosition(home, index);
    pointer.dispatch('pointerdown', x, y, pointerType);
    pointer.dispatch('pointermove', x, y - 80, pointerType);
    advanceFrames(4);
    const risingPosition = home.anchor.position.clone();
    pointer.dispatch('pointermove', x, y - 160, pointerType);
    advanceFrames(4);
    assert.ok(!home.anchor.position.equals(risingPosition));
    const beyondSummit = home.anchor.position.clone();
    advanceFrames(20);
    assert.ok(home.anchor.position.equals(beyondSummit));
    assert.equal(run.state.cardStage, 'lifting');
    assert.equal(run.count('card-lifted'), 0);
    pointer.dispatch('pointermove', x, y - 80, pointerType);
    advanceFrames(4);
    assert.ok(home.anchor.position.distanceTo(risingPosition) < 1e-8);
    pointer.dispatch('pointermove', x, y - 260, pointerType);
    advanceFrames(20);
    assert.equal(run.state.cardStage, 'lifting');
    assert.equal(run.count('card-lifted'), 0);
    assert.ok(pointer.captured.has(1));
    assertHome(homes[1 - index]);
    pointer.dispatch('pointerup', x, y - 260, pointerType);
    settle();
    assert.equal(run.state.selectedCard, index);
    assert.equal(run.state.folderPose, 1);
    assert.equal(run.state.cardStage, 'inspecting');
    assert.equal(run.count('card-lifted'), 1);
    assert.equal(pointer.captured.size, 0);
    pointer.tap(pointerType, ...cardScreenPosition(home));
    settle();
    assert.equal(run.state.cardStage, 'pocket');
    assert.equal(run.count('card-returned'), 1);
    homes.forEach(assertHome);
    assert.deepEqual(surfaces, originalSurfaces);
    assert.deepEqual(renderers, originalRenderers);
    assert.equal(sounds.filter(sound => sound === 'cardPullout').length, 1);
    assert.equal(sounds.filter(sound => sound === 'cardPutback').length, 1);
  });
}

test('vertical close-up drags keep tilting the card without moving it back toward the pocket', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  const home = homeFor(models[0], 0);
  const card = cardLayout(home);
  act(() => run.controls.current!.selectCard(0));
  advanceFrames();
  const position = home.anchor.position.clone();
  for (const pointerType of ['mouse', 'touch', 'pen']) {
    for (const direction of [-1, 1]) {
      const [x, y] = cardScreenPosition(home);
      pointer.dispatch('pointerdown', x, y, pointerType);
      pointer.dispatch('pointermove', x, y + direction * 100, pointerType);
      advanceFrames(20);
      assert.equal(Math.sign(card.mesh.rotation.x), -direction);
      assert.ok(home.anchor.position.equals(position));
      assert.equal(run.state.cardStage, 'inspecting');
      pointer.dispatch('pointerup', x, y + direction * 100, pointerType);
      advanceFrames(20);
      assert.equal(run.state.cardStage, 'inspecting');
      assert.equal(run.count('card-returned'), 0);
      assert.equal(pointer.captured.size, 0);
      if (pointerType !== 'mouse') assert.equal(card.mesh.rotation.x, 0);
    }
  }
});

for (const pointerType of ['mouse', 'touch', 'pen']) {
  for (const direction of [-1, 1]) {
    test(`${pointerType} returns an inspected card only on release of a pronounced ${direction < 0 ? 'upward' : 'downward'} swipe`, async () => {
      const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
      await makeReady();
      if (pointerType === 'touch') resizeViewport(319, 700);
      const pointer = pointerControls(run);
      const home = homeFor(models[0], 0);
      act(() => run.controls.current!.selectCard(0));
      settle();
      const originalSurfaces = [...surfaces];
      const originalRenderers = [...renderers];
      const position = home.anchor.position.clone();
      const [x, y] = cardScreenPosition(home);
      const bounds = cardScreenBounds(home);
      const endY = direction < 0 ? bounds.top - 30 : bounds.bottom + 30;
      pointer.dispatch('pointerdown', x, y, pointerType, { timeStamp: 1000 });
      for (const fraction of [0.25, 0.5, 0.75, 1]) {
        pointer.dispatch('pointermove', x, y + (endY - y) * fraction, pointerType, { timeStamp: 1000 + 160 * fraction });
        advanceFrames(2);
        assert.equal(run.state.cardStage, 'inspecting');
        assert.ok(home.anchor.position.equals(position));
      }
      assert.equal(run.count('return-card'), 0);
      pointer.dispatch('pointerup', x, endY, pointerType, { timeStamp: 1180 });
      settle();
      assert.equal(run.state.cardStage, 'pocket');
      assert.equal(run.count('return-card'), 1);
      assert.equal(run.count('card-returned'), 1);
      assert.equal(pointer.captured.size, 0);
      assertHome(home);
      assert.deepEqual(surfaces, originalSurfaces);
      assert.deepEqual(renderers, originalRenderers);
      assert.equal(sounds.filter(sound => sound === 'cardPutback').length, 1);
    });
  }
}

for (const scenario of ['short edge crossing', 'inside card', 'slow', 'low speed', 'long hold', 'paused release', 'diagonal', 'horizontal detour', 'backtracking', 'background origin'] as const) {
  test(`inspection ${scenario} gestures do not dismiss the card`, async () => {
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const home = homeFor(models[0], 0);
    act(() => run.controls.current!.selectCard(0));
    settle();
    for (const direction of [-1, 1]) {
      const [centerX, centerY] = cardScreenPosition(home);
      const bounds = cardScreenBounds(home);
      const edge = direction < 0 ? bounds.top : bounds.bottom;
      let startX = centerX;
      let startY = centerY;
      let endX = centerX;
      let endY = edge + direction * 30;
      let moveTime = 1140;
      let releaseTime = 1180;
      if (scenario === 'short edge crossing') startY = edge - direction * 10;
      if (scenario === 'inside card') {
        startY = (direction < 0 ? bounds.bottom : bounds.top) + direction * 12;
        endY = edge - direction * 12;
      }
      if (scenario === 'slow') { moveTime = 1500; releaseTime = 1520; }
      if (scenario === 'low speed') { startY = edge - direction * 180; moveTime = 1290; releaseTime = 1300; }
      if (scenario === 'long hold') { moveTime = 2100; releaseTime = 2120; }
      if (scenario === 'paused release') releaseTime = 2200;
      if (scenario === 'diagonal') endX += Math.abs(endY - startY) * 0.5;
      if (scenario === 'background origin') startX = endX = bounds.left - 30;
      pointer.dispatch('pointerdown', startX, startY, 'touch', { timeStamp: 1000 });
      if (scenario === 'horizontal detour') {
        pointer.dispatch('pointermove', startX + Math.abs(endY - startY) * 0.5, startY, 'touch', { timeStamp: 1040 });
      }
      if (scenario === 'backtracking') {
        pointer.dispatch('pointermove', startX, startY + (endY - startY) * 0.75, 'touch', { timeStamp: 1040 });
        pointer.dispatch('pointermove', startX, startY + (endY - startY) * 0.4, 'touch', { timeStamp: 1080 });
      }
      pointer.dispatch('pointermove', endX, endY, 'touch', { timeStamp: moveTime });
      pointer.dispatch('pointerup', endX, endY, 'touch', { timeStamp: releaseTime });
      settle();
      assert.equal(run.state.cardStage, 'inspecting');
      assert.equal(run.count('return-card'), 0);
      assert.equal(pointer.captured.size, 0);
    }
  });
}

for (const direction of [-1, 1]) {
  test(`a fast ${direction < 0 ? 'upward' : 'downward'} gesture released on the tilted card cannot dismiss it past its original edge`, async () => {
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    resizeViewport(1400, 1200);
    const pointer = pointerControls(run);
    const home = homeFor(models[0], 0);
    const card = cardLayout(home);
    act(() => run.controls.current!.selectCard(0));
    settle();
    setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
    const [x, y] = cardScreenPosition(home);
    const flatBounds = cardScreenBounds(home);
    pointer.dispatch('pointermove', x, direction < 0 ? flatBounds.bottom - 1 : flatBounds.top + 1);
    advanceFrames();
    const initialBounds = cardScreenBounds(home, card.mesh);
    const endY = direction < 0 ? initialBounds.top - 25 : initialBounds.bottom + 25;
    const started = time;
    pointer.dispatch('pointerdown', x, y, 'touch', { timeStamp: started });
    pointer.dispatch('pointermove', x, endY, 'touch', { timeStamp: started + 10 });
    for (let frame = 0; frame < 15; frame += 1) advanceFrame(1000 / 60);
    const tiltedBounds = cardScreenBounds(home, card.mesh);
    assert.equal(Math.sign(card.mesh.rotation.x), -direction);
    assert.ok(direction < 0 ? endY > tiltedBounds.top : endY < tiltedBounds.bottom);
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(x / viewportWidth * 2 - 1, 1 - endY / viewportHeight * 2), renderers.at(-1)!.camera!);
    assert.ok(raycaster.intersectObject(card.mesh).length > 0);
    pointer.dispatch('pointerup', x, endY, 'touch', { timeStamp: time });
    advanceFrames();
    assert.equal(run.state.cardStage, 'inspecting');
    assert.equal(run.count('return-card'), 0);
    assert.equal(pointer.captured.size, 0);
  });
}

for (const cancellation of ['pointercancel', 'lostpointercapture', 'blur', 'hidden', 'disabled', 'activation disabled'] as const) {
  test(`a pronounced inspection swipe interrupted by ${cancellation} stays open and ignores stale release`, async () => {
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const home = homeFor(models[0], 0);
    act(() => run.controls.current!.selectCard(0));
    settle();
    const [x, y] = cardScreenPosition(home);
    const endY = cardScreenBounds(home).bottom + 30;
    pointer.dispatch('pointerdown', x, y, 'touch', { timeStamp: 1000 });
    pointer.dispatch('pointermove', x, endY, 'touch', { timeStamp: 1140 });
    if (cancellation === 'blur') act(() => window.dispatchEvent(new window.Event('blur')));
    else if (cancellation === 'hidden') {
      act(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new window.Event('visibilitychange'));
      });
      act(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        document.dispatchEvent(new window.Event('visibilitychange'));
      });
    } else if (cancellation === 'disabled') act(() => run.setInteractionEnabled(false));
    else if (cancellation === 'activation disabled') act(() => run.setActivationEnabled(false));
    else pointer.dispatch(cancellation, x, endY, 'touch', { timeStamp: 1150 });
    settle();
    if (cancellation === 'disabled') act(() => run.setInteractionEnabled(true));
    if (cancellation === 'activation disabled') act(() => run.setActivationEnabled(true));
    pointer.dispatch('pointerup', x, endY, 'touch', { timeStamp: 1180 });
    settle();
    assert.equal(run.state.cardStage, 'inspecting');
    assert.equal(run.count('return-card'), 0);
    assert.equal(pointer.captured.size, 0);
  });
}

test('partial card pulls return on release and can follow the finger back into the pocket before release', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  const home = homeFor(models[0], 0);
  for (const reversing of [false, true]) {
    const [x, y] = cardGrabPosition(home, 0);
    pointer.dispatch('pointerdown', x, y, 'touch');
    pointer.dispatch('pointermove', x, y - (reversing ? 80 : 30), 'touch');
    advanceFrames(4);
    const raisedY = home.anchor.getWorldPosition(new THREE.Vector3()).y;
    if (reversing) {
      pointer.dispatch('pointermove', x, y, 'touch');
      advanceFrames(4);
      assert.ok(home.anchor.getWorldPosition(new THREE.Vector3()).y < raisedY);
    }
    pointer.dispatch('pointerup', x, y - (reversing ? 0 : 30), 'touch');
    settle();
    assert.equal(run.state.cardStage, 'pocket');
    assert.equal(run.count('card-lifted'), 0);
    assert.equal(pointer.captured.size, 0);
    assertHome(home);
  }
});

for (const [rate, distance] of [[60, 50], [120, 50], [240, 50], [120, 40]]) {
  for (const releaseJitter of [0, 1, 2]) {
    test(`short ${distance}px extraction flicks finish at ${rate} Hz with ${releaseJitter}px reverse release jitter`, async () => {
      const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
      await makeReady();
      const pointer = pointerControls(run);
      const home = homeFor(models[0], 0);
      const [x, y] = cardGrabPosition(home, 0);
      const steps = rate * distance / 600;
      pointer.dispatch('pointerdown', x, y, 'touch', { timeStamp: 1000 });
      for (let step = 1; step <= steps; step += 1) {
        pointer.dispatch('pointermove', x, y - distance * step / steps, 'touch', { timeStamp: 1000 + step * 1000 / rate });
      }
      pointer.dispatch('pointerup', x, y - distance + releaseJitter, 'touch', { timeStamp: 1000 + (steps + 1) * 1000 / rate });
      settle();
      assert.equal(run.state.cardStage, 'inspecting');
      assert.equal(run.count('card-lifted'), 1);
    });
  }
}

for (const reverseDistance of [8, 9]) {
  test(`${reverseDistance}px of accumulated reversal ${reverseDistance === 8 ? 'preserves' : 'cancels'} a short extraction flick`, async () => {
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const home = homeFor(models[0], 0);
    const [x, y] = cardGrabPosition(home, 0);
    pointer.dispatch('pointerdown', x, y, 'touch', { timeStamp: 1000 });
    pointer.dispatch('pointermove', x, y - 50, 'touch', { timeStamp: 1060 });
    pointer.dispatch('pointermove', x, y - 47, 'touch', { timeStamp: 1064 });
    pointer.dispatch('pointermove', x, y - 44, 'touch', { timeStamp: 1068 });
    pointer.dispatch('pointerup', x, y - 50 + reverseDistance, 'touch', { timeStamp: 1072 });
    settle();
    assert.equal(run.state.cardStage, reverseDistance === 8 ? 'inspecting' : 'pocket');
    assert.equal(run.count('card-lifted'), reverseDistance === 8 ? 1 : 0);
    if (reverseDistance === 9) assertHome(home);
  });
}

for (const releaseJitter of [1, 2]) {
  test(`short downward flicks cancel a raised card with ${releaseJitter}px reverse release jitter`, async () => {
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const home = homeFor(models[0], 0);
    const [x, y] = cardGrabPosition(home, 0);
    pointer.dispatch('pointerdown', x, y, 'touch', { timeStamp: 1000 });
    pointer.dispatch('pointermove', x, y - 260, 'touch', { timeStamp: 1400 });
    settle();
    for (let step = 1; step <= 10; step += 1) {
      pointer.dispatch('pointermove', x, y - 260 + step * 5, 'touch', { timeStamp: 1400 + step * 1000 / 120 });
    }
    pointer.dispatch('pointerup', x, y - 210 - releaseJitter, 'touch', { timeStamp: 1400 + 11 * 1000 / 120 });
    settle();
    assert.equal(run.state.cardStage, 'pocket');
    assert.equal(run.count('card-lifted'), 0);
    assertHome(home);
  });
}

test('a paused short pull with small release movement no longer counts as a flick', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  const home = homeFor(models[0], 0);
  const [x, y] = cardGrabPosition(home, 0);
  pointer.dispatch('pointerdown', x, y, 'touch', { timeStamp: 1000 });
  pointer.dispatch('pointermove', x, y - 50, 'touch', { timeStamp: 1060 });
  pointer.dispatch('pointerup', x, y - 51, 'touch', { timeStamp: 2060 });
  settle();
  assert.equal(run.state.cardStage, 'pocket');
  assert.equal(run.count('card-lifted'), 0);
  assertHome(home);
});

test('reverse jitter during a pause cannot keep a short extraction flick alive', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  const home = homeFor(models[0], 0);
  const [x, y] = cardGrabPosition(home, 0);
  pointer.dispatch('pointerdown', x, y, 'touch', { timeStamp: 1000 });
  pointer.dispatch('pointermove', x, y - 50, 'touch', { timeStamp: 1060 });
  pointer.dispatch('pointermove', x, y - 49, 'touch', { timeStamp: 1100 });
  pointer.dispatch('pointermove', x, y - 48, 'touch', { timeStamp: 1140 });
  pointer.dispatch('pointerup', x, y - 47, 'touch', { timeStamp: 1180 });
  settle();
  assert.equal(run.state.cardStage, 'pocket');
  assert.equal(run.count('card-lifted'), 0);
  assertHome(home);
});

for (const reverseDistance of [2, 50]) {
  test(`${reverseDistance === 2 ? 'tiny release jitter preserves' : 'a deliberate reverse flick cancels'} a full card pull`, async () => {
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const home = homeFor(models[0], 0);
    const [x, y] = cardGrabPosition(home, 0);
    pointer.dispatch('pointerdown', x, y, 'touch', { timeStamp: 1000 });
    pointer.dispatch('pointermove', x, y - 260, 'touch', { timeStamp: 1400 });
    advanceFrames(4);
    pointer.dispatch('pointerup', x, y - 260 + reverseDistance, 'touch', { timeStamp: 1400 + 1000 / 240 });
    settle();
    assert.equal(run.state.cardStage, reverseDistance === 2 ? 'inspecting' : 'pocket');
    assert.equal(run.count('card-lifted'), reverseDistance === 2 ? 1 : 0);
    if (reverseDistance !== 2) assertHome(home);
  });
}

for (const cancellation of ['pointercancel', 'lostpointercapture', 'blur', 'hidden'] as const) {
  test(`a vertical card drag interrupted by ${cancellation} restores its source and ignores stale release`, async () => {
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const home = homeFor(models[0], 1);
    for (const fromPocket of [true, false]) {
      if (!fromPocket) {
        act(() => run.controls.current!.selectCard(1));
        settle();
      }
      const [x, y] = fromPocket ? cardGrabPosition(home, 1) : cardScreenPosition(home);
      const endY = y + (fromPocket ? -40 : 150);
      pointer.dispatch('pointerdown', x, y, 'touch');
      pointer.dispatch('pointermove', x, endY, 'touch');
      advanceFrames(4);
      assert.ok(pointer.captured.has(1));
      if (cancellation === 'blur') {
        act(() => window.dispatchEvent(new window.Event('blur')));
      } else if (cancellation === 'hidden') {
        act(() => {
          Object.defineProperty(document, 'hidden', { configurable: true, value: true });
          document.dispatchEvent(new window.Event('visibilitychange'));
        });
        assert.equal(frames.size, 0);
        act(() => {
          Object.defineProperty(document, 'hidden', { configurable: true, value: false });
          document.dispatchEvent(new window.Event('visibilitychange'));
        });
      } else pointer.dispatch(cancellation, x, endY, 'touch');
      settle();
      assert.equal(pointer.captured.size, 0);
      assert.equal(run.state.cardStage, fromPocket ? 'pocket' : 'inspecting');
      if (fromPocket) assertHome(home);
      const finished = run.state;
      const eventCount = run.events.length;
      pointer.dispatch('pointerup', x, endY, 'touch');
      act(() => pointer.host.dispatchEvent(new window.MouseEvent('click', { bubbles: true, detail: 1 })));
      settle();
      assert.equal(run.state, finished);
      assert.equal(run.events.length, eventCount);
    }
  });
}

for (const cancellation of ['pointercancel', 'lostpointercapture', 'blur', 'hidden', 'disabled'] as const) {
  test(`a full held pull returns after ${cancellation} and ignores its stale release`, async () => {
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const home = homeFor(models[0], 0);
    const [x, y] = cardGrabPosition(home, 0);
    pointer.dispatch('pointerdown', x, y, 'touch');
    pointer.dispatch('pointermove', x, y - 260, 'touch');
    advanceFrames(4);
    if (cancellation === 'blur') {
      act(() => window.dispatchEvent(new window.Event('blur')));
    } else if (cancellation === 'hidden') {
      act(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new window.Event('visibilitychange'));
      });
      act(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        document.dispatchEvent(new window.Event('visibilitychange'));
      });
    } else if (cancellation === 'disabled') {
      act(() => run.setInteractionEnabled(false));
    } else pointer.dispatch(cancellation, x, y - 260, 'touch');
    settle();
    assert.equal(run.state.cardStage, 'pocket');
    assert.equal(run.count('card-lifted'), 0);
    assert.equal(run.count('card-returned'), 1);
    assert.equal(pointer.captured.size, 0);
    if (cancellation === 'disabled') act(() => run.setInteractionEnabled(true));
    pointer.dispatch('pointerup', x, y + 260, 'touch');
    act(() => pointer.host.dispatchEvent(new window.MouseEvent('click', { bubbles: true, detail: 1 })));
    settle();
    assert.equal(run.state.cardStage, 'pocket');
    assert.equal(run.count('card-returned'), 1);
  });
}

test('release-only upward movement extracts a card without treating ordinary close-up movement as dismissal', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  const home = homeFor(models[0], 0);
  const [x, y] = cardGrabPosition(home, 0);
  pointer.dispatch('pointerdown', x, y);
  pointer.dispatch('pointerup', x, y - 180);
  settle();
  assert.equal(run.state.cardStage, 'inspecting');
  assert.equal(run.count('card-lifted'), 1);
  const [returnX, returnY] = cardScreenPosition(home);
  pointer.dispatch('pointerdown', returnX, returnY);
  pointer.dispatch('pointerup', returnX, returnY + 180);
  settle();
  assert.equal(run.state.cardStage, 'inspecting');
  assert.equal(run.count('card-returned'), 0);
  assert.equal(pointer.captured.size, 0);
});

test('suspending interaction cancels a held card drag without another movement and ignores its later release', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  const home = homeFor(models[0], 0);
  for (const fromPocket of [true, false]) {
    if (!fromPocket) {
      act(() => run.controls.current!.selectCard(0));
      settle();
    }
    const [x, y] = fromPocket ? cardGrabPosition(home, 0) : cardScreenPosition(home);
    const endY = y + (fromPocket ? -40 : 120);
    pointer.dispatch('pointerdown', x, y, 'touch');
    pointer.dispatch('pointermove', x, endY, 'touch');
    advanceFrames(4);
    assert.ok(pointer.captured.has(1));
    act(() => run.setInteractionEnabled(false));
    settle();
    assert.equal(pointer.captured.size, 0);
    assert.equal(run.state.cardStage, fromPocket ? 'pocket' : 'inspecting');
    if (fromPocket) assertHome(home);
    act(() => run.setInteractionEnabled(true));
    settle();
    const eventCount = run.events.length;
    pointer.dispatch('pointerup', x, endY, 'touch');
    settle();
    assert.equal(run.events.length, eventCount);
    assert.equal(run.state.cardStage, fromPocket ? 'pocket' : 'inspecting');
  }
});

test('disabling activation before release cancels active card pulls and rejects pending pulls without waiting for a frame', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  const home = homeFor(models[0], 0);
  for (const active of [false, true]) {
    const [x, y] = cardGrabPosition(home, 0);
    pointer.dispatch('pointerdown', x, y, 'touch');
    if (active) {
      pointer.dispatch('pointermove', x, y - 40, 'touch');
      advanceFrames(4);
      assert.equal(run.state.selectedCard, 0);
    }
    act(() => run.setActivationEnabled(false));
    pointer.dispatch('pointerup', x, y - 40, 'touch');
    assert.equal(pointer.captured.size, 0);
    settle();
    assert.equal(run.state.cardStage, 'pocket');
    assert.equal(run.count('card-lifted'), 0);
    assertHome(home);
    act(() => run.setActivationEnabled(true));
    settle();
  }
});

test('disabling activation cancels an inspection press before release without dismissing the card', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  const home = homeFor(models[0], 0);
  act(() => run.controls.current!.selectCard(0));
  settle();
  for (const moved of [false, true]) {
    const [x, y] = cardScreenPosition(home);
    pointer.dispatch('pointerdown', x, y, 'touch');
    if (moved) pointer.dispatch('pointermove', x, y + 120, 'touch');
    act(() => run.setActivationEnabled(false));
    pointer.dispatch('pointerup', x, y + (moved ? 120 : 0), 'touch');
    assert.equal(pointer.captured.size, 0);
    settle();
    assert.equal(run.state.cardStage, 'inspecting');
    assert.equal(run.count('card-returned'), 0);
    act(() => run.setActivationEnabled(true));
    settle();
  }
});

test('vertical background drags do not select cards and horizontal drags on cards still fold the folder', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  const homes = [homeFor(models[0], 0), homeFor(models[0], 1)];
  pointer.dispatch('pointerdown', 5, 5, 'touch');
  pointer.dispatch('pointermove', 5, -150, 'touch');
  pointer.dispatch('pointerup', 5, -150, 'touch');
  settle();
  assert.equal(run.state.selectedCard, null);
  assert.equal(run.state.folderPose, 1);
  const [x, y] = cardGrabPosition(homes[0], 0);
  pointer.dispatch('pointerdown', x, y, 'touch');
  pointer.dispatch('pointermove', x + 180, y, 'touch');
  pointer.dispatch('pointerup', x + 180, y, 'touch');
  settle();
  assert.equal(run.state.selectedCard, null);
  assert.equal(run.state.folderPose, 0);
  assert.equal(run.count('select-card'), 0);
  homes.forEach(assertHome);
});

test('a horizontal folder drag started on a card cannot become a card drag when its direction changes', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  const home = homeFor(models[0], 0);
  const [x, y] = cardGrabPosition(home, 0);
  pointer.dispatch('pointerdown', x, y, 'touch');
  pointer.dispatch('pointermove', x + 7, y, 'touch');
  advanceFrames(2);
  pointer.dispatch('pointermove', x + 6, y - 12, 'touch');
  advanceFrames(2);
  assert.equal(run.count('select-card'), 0);
  assert.equal(run.state.selectedCard, null);
  pointer.dispatch('pointermove', x + 180, y - 12, 'touch');
  pointer.dispatch('pointerup', x + 180, y - 12, 'touch');
  settle();
  assert.equal(run.state.folderPose, 0);
  assert.equal(run.count('select-card'), 0);
  assert.equal(sounds.filter(sound => sound === 'folderDragStart').length, 1);
  assert.equal(sounds.filter(sound => sound === 'folderDragEnd').length, 1);
  assert.equal(pointer.captured.size, 0);
  assertHome(home);
});

test('a held partial pull remains in front of its pocket after resize and can still return', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  const home = homeFor(models[0], 1);
  const [x, y] = cardGrabPosition(home, 1);
  pointer.dispatch('pointerdown', x, y, 'touch');
  pointer.dispatch('pointermove', x, y - 40, 'touch');
  advanceFrames(4);
  act(() => {
    viewportWidth = 319;
    viewportHeight = 700;
    observers.forEach(observer => observer.callback());
  });
  advanceFrames(12);
  const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(home.parent.getWorldQuaternion(new THREE.Quaternion()));
  const pocketDepth = home.parent.localToWorld(home.position.clone()).dot(normal);
  assert.ok(home.anchor.getWorldPosition(new THREE.Vector3()).dot(normal) >= pocketDepth - 1e-8);
  assert.equal(run.count('card-lifted'), 0);
  assert.equal(run.count('card-returned'), 0);
  pointer.dispatch('pointermove', x, y, 'touch');
  pointer.dispatch('pointerup', x, y, 'touch');
  settle();
  assert.equal(run.state.cardStage, 'pocket');
  assert.equal(pointer.captured.size, 0);
  assertHome(home);
});

for (const direction of [-1, 1]) {
  test(`a ${direction < 0 ? 'upward' : 'downward'} drag cannot take over an automatic card transition`, async () => {
    setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const home = homeFor(models[0], 0);
    act(() => run.controls.current!.selectCard(0));
    for (const lifting of [true, false]) {
      if (!lifting) act(() => run.controls.current!.returnCard());
      advanceFrames(2);
      const [x, y] = cardScreenPosition(home);
      pointer.dispatch('pointerdown', x, y, 'touch', { timeStamp: 1000 });
      pointer.dispatch('pointermove', x, y + direction * 400, 'touch', { timeStamp: 1120 });
      advanceFrames(20);
      assert.equal(run.state.cardStage, lifting ? 'inspecting' : 'pocket');
      pointer.dispatch('pointerup', x, y + direction * 400, 'touch', { timeStamp: 1180 });
      advanceFrames(20);
      assert.equal(run.state.cardStage, lifting ? 'inspecting' : 'pocket');
      assert.equal(pointer.captured.size, 0);
    }
    assertHome(home);
  });
}

for (const distance of [40, 260]) {
  test(`Escape returns a ${distance < 260 ? 'partial' : 'full held'} card pull and ignores its stale release`, async () => {
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const home = homeFor(models[0], 0);
    const [x, y] = cardGrabPosition(home, 0);
    pointer.dispatch('pointerdown', x, y, 'touch');
    pointer.dispatch('pointermove', x, y - distance, 'touch');
    advanceFrames(4);
    assert.equal(run.state.selectedCard, 0);
    act(() => { assert.equal(run.controls.current!.escape(), true); });
    settle();
    assert.equal(run.state.cardStage, 'pocket');
    assert.equal(pointer.captured.size, 0);
    const selections = run.count('select-card');
    pointer.dispatch('pointerup', x, y - distance, 'touch');
    settle();
    assert.equal(run.state.cardStage, 'pocket');
    assert.equal(run.count('select-card'), selections);
    assertHome(home);
  });
}

for (const [position, x] of [['outside', 870], ['inside', 530]] as const) {
  test(`releasing an inspection mouse drag ${position} the card preserves the matching hover tilt`, async () => {
    setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const card = cardLayout(homeFor(models[0], 0));
    act(() => run.controls.current!.selectCard(0));
    advanceFrames();
    pointer.dispatch('pointerdown', 490, 300);
    pointer.dispatch('pointermove', x, 340);
    advanceFrames();
    assert.notEqual(card.mesh.rotation.x, 0);
    assert.notEqual(card.mesh.rotation.y, 0);
    const heldTilt = card.mesh.rotation.clone();
    pointer.dispatch('pointerup', x, 340);
    advanceFrames();
    assert.equal(pointer.captured.size, 0);
    assert.equal(run.state.cardStage, 'inspecting');
    assert.equal(run.count('return-card'), 0);
    if (position === 'outside') {
      assert.equal(card.mesh.rotation.x, 0);
      assert.equal(card.mesh.rotation.y, 0);
    } else assert.ok(card.mesh.rotation.equals(heldTilt));
  });
}

for (const pointerType of ['mouse', 'touch']) {
  for (const reducedMotion of [false, true]) {
    test(`${pointerType} taps repeatedly reverse moving cards without snapping with ${reducedMotion ? 'reduced' : 'normal'} motion`, async () => {
      setMediaQueryMatches('(prefers-reduced-motion: reduce)', reducedMotion);
      const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
      await makeReady();
      const pointer = pointerControls(run);
      const model = models[0];
      const homes = [homeFor(model, 0), homeFor(model, 1)];
      const home = homes[1];
      const reverse = (stage: 'lifting' | 'returning') => {
        const position = home.anchor.position.clone();
        const quaternion = home.anchor.quaternion.clone();
        const scale = home.anchor.scale.clone();
        pointer.tap(pointerType, ...cardScreenPosition(home));
        assert.equal(run.state.cardStage, stage);
        assert.equal(run.state.selectedCard, 1);
        assert.equal(pointer.captured.size, 0);
        assert.ok(home.anchor.position.equals(position));
        assert.ok(home.anchor.quaternion.equals(quaternion));
        assert.ok(home.anchor.scale.equals(scale));
        advanceFrame(0.1);
        assert.equal(run.state.cardStage, stage);
        assert.ok(home.anchor.position.distanceTo(position) < 0.01);
        assert.ok(home.anchor.quaternion.angleTo(quaternion) < 0.01);
        assert.ok(home.anchor.scale.distanceTo(scale) < 0.01);
        assertHome(homes[0]);
        if (reducedMotion) assertSquareOpen(model);
        else assertCalmOpen(model);
      };
      act(() => run.controls.current!.selectCard(1));
      advanceFrame(16);
      for (let count = 0; count < 5; count += 1) advanceFrame(reducedMotion ? 16 : 45);
      for (let count = 0; count < 3; count += 1) {
        reverse('returning');
        advanceFrame(12);
        reverse('lifting');
        advanceFrame(12);
      }
      assert.equal(run.count('card-lifted'), 0);
      assert.equal(run.count('card-returned'), 0);
      advanceFrames();
      assert.equal(run.state.cardStage, 'inspecting');
      assert.equal(run.count('card-lifted'), 1);
      pointer.tap(pointerType, ...cardScreenPosition(home));
      advanceFrame(16);
      advanceFrame(16);
      reverse('lifting');
      advanceFrames();
      assert.equal(run.state.cardStage, 'inspecting');
      assert.equal(run.count('card-lifted'), 2);
      pointer.tap(pointerType, ...cardScreenPosition(home));
      advanceFrames();
      assert.equal(run.state.cardStage, 'pocket');
      assert.equal(run.count('card-returned'), 1);
      homes.forEach(assertHome);
      if (reducedMotion) assertSquareOpen(model);
      else assertCalmOpen(model);
    });
  }

  test(`${pointerType} taps can cancel or reverse a lift before its first frame`, async () => {
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const home = homeFor(models[0], 0);
    act(() => run.controls.current!.selectCard(0));
    pointer.tap(pointerType, ...cardScreenPosition(home));
    assert.equal(run.state.cardStage, 'returning');
    assertHome(home);
    settle();
    assert.equal(run.state.cardStage, 'pocket');
    assert.equal(run.count('card-lifted'), 0);
    assert.equal(run.count('card-returned'), 1);
    assertHome(home);

    act(() => run.controls.current!.selectCard(0));
    pointer.tap(pointerType, ...cardScreenPosition(home));
    pointer.tap(pointerType, ...cardScreenPosition(home));
    assert.equal(run.state.cardStage, 'lifting');
    assertHome(home);
    settle();
    assert.equal(run.state.cardStage, 'inspecting');
    assert.equal(run.count('card-lifted'), 1);
    act(() => run.controls.current!.returnCard());
    settle();
    assert.equal(run.state.cardStage, 'pocket');
    assertHome(home);
  });

  test(`${pointerType} drags and cancelled presses do not reverse card transitions`, async () => {
    setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const home = homeFor(models[0], 0);
    act(() => run.controls.current!.selectCard(0));
    advanceFrame(40);
    for (const stage of ['lifting', 'returning'] as const) {
      if (stage === 'returning') {
        advanceFrames();
        act(() => run.controls.current!.returnCard());
        advanceFrame(40);
      }
      const [x, y] = cardScreenPosition(home);
      pointer.dispatch('pointerdown', x, y, pointerType);
      pointer.dispatch('pointermove', x + 20, y, pointerType);
      pointer.dispatch('pointerup', x + 20, y, pointerType);
      assert.equal(run.state.cardStage, stage);
      for (const cancellation of ['pointercancel', 'lostpointercapture']) {
        pointer.dispatch('pointerdown', x, y, pointerType);
        pointer.dispatch(cancellation, x, y, pointerType);
        pointer.dispatch('pointerup', x, y, pointerType);
        assert.equal(run.state.cardStage, stage);
        assert.equal(pointer.captured.size, 0);
      }
    }
    assert.equal(run.count('select-card'), 1);
    assert.equal(run.count('return-card'), 1);
    advanceFrames();
    assert.equal(run.state.cardStage, 'pocket');
    assertHome(home);
  });

  test(`${pointerType} release after lifting finishes returns the inspected card`, async () => {
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const home = homeFor(models[0], 1);
    act(() => run.controls.current!.selectCard(1));
    advanceFrame();
    const [x, y] = cardScreenPosition(home);
    pointer.dispatch('pointerdown', x, y, pointerType);
    settle();
    assert.equal(run.state.cardStage, 'inspecting');
    assert.ok(pointer.captured.has(1));
    pointer.dispatch('pointerup', x, y, pointerType);
    assert.equal(run.state.cardStage, 'returning');
    settle();
    assert.equal(run.state.cardStage, 'pocket');
    assertHome(home);
  });

  for (const action of ['escape', 'activate', 'navigate', 'selectCard'] as const) {
    test(`${pointerType} pending return tap cannot undo ${action}`, async () => {
      const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
      await makeReady();
      const pointer = pointerControls(run);
      const home = homeFor(models[0], 0);
      act(() => run.controls.current!.selectCard(0));
      settle();
      act(() => run.controls.current!.returnCard());
      advanceFrame();
      const [x, y] = cardScreenPosition(home);
      pointer.dispatch('pointerdown', x, y, pointerType);
      settle();
      assert.equal(run.state.cardStage, 'pocket');
      assert.ok(pointer.captured.has(1));
      act(() => {
        if (action === 'navigate') run.controls.current!.navigate(-1);
        else if (action === 'selectCard') run.controls.current!.selectCard(1);
        else run.controls.current![action]();
      });
      assert.equal(pointer.captured.size, 0);
      settle();
      const expectedState = run.state;
      pointer.dispatch('pointerup', x, y, pointerType);
      settle();
      assert.equal(run.state, expectedState);
      assert.equal(run.state.selectedCard, action === 'selectCard' ? 1 : null);
      assert.equal(run.state.folderPose, action === 'selectCard' ? 1 : 0);
      assertHome(home);
    });
  }

  test(`${pointerType} release after returning finishes reopens the originally pressed card`, async () => {
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const home = homeFor(models[0], 0);
    act(() => run.controls.current!.selectCard(0));
    settle();
    act(() => run.controls.current!.returnCard());
    advanceFrame();
    const [x, y] = cardScreenPosition(home);
    pointer.dispatch('pointerdown', x, y, pointerType);
    assert.ok(pointer.captured.has(1));
    settle();
    assert.equal(run.state.cardStage, 'pocket');
    assert.ok(pointer.captured.has(1));
    pointer.dispatch('pointerup', x, y, pointerType);
    assert.equal(pointer.captured.size, 0);
    assert.equal(run.state.cardStage, 'lifting');
    assert.equal(run.state.selectedCard, 0);
    settle();
    assert.equal(run.state.cardStage, 'inspecting');
    assert.equal(run.count('select-card'), 2);
    act(() => run.controls.current!.returnCard());
    settle();
    assertHome(home);
  });
}

test('Escape cancels a held inspection pointer so release cannot select the card again', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  act(() => run.controls.current!.selectCard(0));
  settle();
  pointer.dispatch('pointerdown');
  act(() => run.controls.current!.escape());
  settle();
  assert.equal(run.state.cardStage, 'pocket');
  pointer.dispatch('pointerup');
  settle();
  assert.equal(run.state.cardStage, 'pocket');
  assert.equal(run.count('select-card'), 1);
});


test('card edits replace only changed materials and preserve the open folder and current effect', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  await act(async () => run.setCardEffect(DRIF_EFFECTS['swsh6-196']));
  settle();
  const model = models[0];
  const homes = [homeFor(model, 0), homeFor(model, 1)];
  const meshes = homes.map(home => cardLayout(home).mesh);
  const previous = [...surfaces];
  const state = run.state;
  const controls = run.controls.current;
  deferSurfaceReady = true;
  run.setCards([{ ...run.cards[0], imageSrc: '/card-c.png', foilSrc: '/foil-c.png', textureSrc: '/mask-c.png' }, run.cards[1]]);
  const replacement = surfaces[2];
  assert.equal(models.length, 1);
  assert.equal(renderers.length, 1);
  assert.equal(run.controls.current, controls);
  assert.equal(run.state, state);
  assert.equal(model.phase, 1);
  homes.forEach(assertHome);
  assert.deepEqual(homes.map(home => cardLayout(home).mesh), meshes);
  assert.equal(previous[0].disposeCalls, 1);
  assert.equal(previous[1].disposeCalls, 0);
  assert.equal(meshes[0].material, replacement.material);
  assert.equal(meshes[1].material, previous[1].material);
  assert.equal(meshes[0].visible, false);
  assert.equal(meshes[1].visible, true);
  assert.equal(run.cardReadyChanges.at(-1), false);
  assert.equal(replacement.effects.at(-1), DRIF_EFFECTS['swsh6-196']);
  await act(async () => { replacement.resolveReady(); await replacement.ready; });
  settle();
  assert.equal(run.cardReadyChanges.at(-1), true);
  meshes.forEach(mesh => assert.equal(mesh.visible, true));
  const readiness = [...run.cardReadyChanges];
  run.setCards([{ ...run.cards[0] }, { ...run.cards[1] }]);
  assert.equal(surfaces.length, 3);
  assert.deepEqual(run.cardReadyChanges, readiness);
  run.view.unmount();
  assert.ok(surfaces.every(surface => surface.disposeCalls === 1));
});

test('editing an inspected card preserves its anchor and allows returning it to its pocket', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const home = homeFor(models[0], 0);
  const mesh = cardLayout(home).mesh;
  act(() => run.controls.current!.selectCard(0));
  settle();
  const inspection = home.anchor.matrixWorld.clone();
  const scene = renderers[0].scene;
  await act(async () => run.setCards([run.cards[1], run.cards[1]]));
  settle();
  assert.equal(run.state.cardStage, 'inspecting');
  assert.equal(run.state.selectedCard, 0);
  assert.equal(home.anchor.parent, scene);
  assert.ok(home.anchor.matrixWorld.equals(inspection));
  assert.equal(cardLayout(home).mesh, mesh);
  assert.equal(mesh.material, surfaces[2].material);
  assert.equal(surfaces[2].card, run.cards[1]);
  assert.equal(models.length, 1);
  assert.equal(renderers.length, 1);
  act(() => run.controls.current!.returnCard());
  settle();
  assert.equal(run.state.cardStage, 'pocket');
  assert.equal(document.activeElement, run.view.getByRole('group', { name: 'Interactive Mi Note Cards folder' }));
  assert.equal(run.count('card-lifted'), 1);
  assert.equal(run.count('card-returned'), 1);
  assertHome(home);
});

test('finishing a card return preserves focus in an ID input being edited', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  act(() => run.controls.current!.selectCard(0));
  settle();
  act(() => run.controls.current!.returnCard());
  advanceFrame();
  assert.equal(run.state.cardStage, 'returning');
  const input = document.createElement('input');
  input.type = 'number';
  input.setAttribute('aria-label', 'Left card ID');
  run.view.container.append(input);
  input.focus();
  input.value = '1430';
  await act(async () => run.setCards([{ ...run.cards[0], imageSrc: '/fronts/1430.webp' }, run.cards[1]]));
  settle();
  assert.equal(run.state.cardStage, 'pocket');
  assert.equal(document.activeElement, input);
  assert.equal(input.value, '1430');
});

for (const transition of ['lifting', 'returning'] as const) {
  test(`card edits during ${transition} preserve the active animation`, async () => {
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const home = homeFor(models[0], 0);
    act(() => run.controls.current!.selectCard(0));
    if (transition === 'returning') {
      settle();
      act(() => run.controls.current!.returnCard());
    }
    advanceFrame();
    assert.equal(run.state.cardStage, transition);
    const position = home.anchor.position.clone();
    deferSurfaceReady = true;
    run.setCards([{ ...run.cards[0], imageSrc: '/card-c.png' }, run.cards[1]]);
    assert.ok(home.anchor.position.equals(position));
    assert.equal(run.state.cardStage, transition);
    assert.equal(models.length, 1);
    settle();
    assert.equal(run.state.cardStage, transition === 'lifting' ? 'inspecting' : 'pocket');
    await act(async () => { surfaces[2].resolveReady(); await surfaces[2].ready; });
    settle();
    assert.equal(run.cardReadyChanges.at(-1), true);
    assert.equal(cardLayout(home).mesh.visible, true);
    if (transition === 'returning') assertHome(home);
    else assert.equal(home.anchor.parent, renderers[0].scene);
    assert.equal(run.count('card-lifted'), 1);
    assert.equal(run.count('card-returned'), transition === 'returning' ? 1 : 0);
  });
}

test('card edits keep an active seal peel and its completion on the same model', async () => {
  setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
  const run = harness();
  await makeReady();
  act(() => { for (let count = 0; count < 4; count += 1) run.controls.current!.activate(); });
  advanceFrame();
  const model = models[0];
  assert.equal(run.state.stage, 'seal-peeling');
  assert.equal(model.sealStarts, 1);
  await act(async () => run.setCards([{ ...run.cards[0], textureSrc: '/mask-c.png' }, run.cards[1]]));
  assert.equal(models.length, 1);
  advanceFrames();
  assert.equal(run.state.stage, 'interactive');
  assert.equal(model.sealStarts, 1);
  assert.equal(run.count('seal-finished'), 1);
  assert.equal(surfaces[2].card.textureSrc, '/mask-c.png');
});

for (const outcome of ['ready', 'failure'] as const) {
  test(`rapid card edits ignore obsolete ${outcome} and wait for both current surfaces`, async () => {
    deferSurfaceReady = true;
    const run = harness();
    await makeReady();
    const previous = [...surfaces];
    run.setCards([{ ...run.cards[0], imageSrc: '/card-c.png' }, { ...run.cards[1], foilSrc: '/foil-d.png' }]);
    const current = surfaces.slice(2);
    assert.ok(previous.every(surface => surface.disposeCalls === 1));
    run.setCardEffect(DRIF_EFFECTS['swsh6-196']);
    const readiness = [...run.cardReadyChanges];
    const errors = [...run.cardErrors];
    await act(async () => {
      previous.forEach(surface => {
        if (outcome === 'ready') surface.resolveReady();
        else surface.rejectReady(new Error('Obsolete card error'));
      });
      await Promise.allSettled(previous.map(surface => surface.ready));
    });
    assert.deepEqual(run.cardReadyChanges, readiness);
    assert.deepEqual(run.cardErrors, errors);
    await act(async () => { current[0].resolveReady(); await current[0].ready; });
    assert.equal(run.cardReadyChanges.at(-1), false);
    const meshes = [homeFor(models[0], 0), homeFor(models[0], 1)].map(home => cardLayout(home).mesh);
    meshes.forEach(mesh => assert.equal(mesh.visible, false));
    await act(async () => { current[1].resolveReady(); await current[1].ready; });
    settle();
    assert.equal(run.cardReadyChanges.at(-1), true);
    meshes.forEach((mesh, index) => {
      assert.equal(mesh.material, current[index].material);
      assert.equal(mesh.visible, true);
      assert.equal(current[index].effects.at(-1), DRIF_EFFECTS['swsh6-196']);
    });
    assert.equal(renderers.length, 1);
    assert.deepEqual(run.errors, []);
  });
}

test('a new card ID clears a load failure and a newer effect wins over its pending load', async () => {
  const run = harness();
  await makeReady();
  deferSurfaceReady = true;
  run.setCards([{ ...run.cards[0], imageSrc: '/missing.png' }, run.cards[1]]);
  const error = new Error('Card unavailable');
  await act(async () => {
    surfaces[2].rejectReady(error);
    await surfaces[2].ready.catch(() => undefined);
  });
  assert.equal(run.cardErrors.at(-1), error);
  assert.equal(run.cardReadyChanges.at(-1), false);
  run.setCards([{ ...run.cards[0], imageSrc: '/card-c.png' }, run.cards[1]]);
  assert.equal(run.cardErrors.at(-1), null);
  const current = surfaces[3];
  current.effectReadiness.set('lighting-only', Promise.resolve());
  await act(async () => run.setCardEffect(CARD_NFT_2_NEUTRAL_CARD_EFFECT));
  settle();
  assert.equal(run.cardReadyChanges.at(-1), true);
  assert.equal(current.material.uniforms.uEffect.value, 2);
  const errors = [...run.cardErrors];
  const readiness = [...run.cardReadyChanges];
  await act(async () => {
    current.rejectReady(new Error('Obsolete effect failed'));
    await current.ready.catch(() => undefined);
  });
  assert.deepEqual(run.cardErrors, errors);
  assert.deepEqual(run.cardReadyChanges, readiness);
  assert.equal(renderers.length, 1);
});

test('unmount disposes replacement surfaces and ignores their late completion', async () => {
  const run = harness();
  await makeReady();
  deferSurfaceReady = true;
  run.setCards([{ ...run.cards[0], imageSrc: '/card-c.png' }, run.cards[1]]);
  run.setCards([{ ...run.cards[0], imageSrc: '/card-d.png' }, run.cards[1]]);
  run.view.unmount();
  assert.ok(surfaces.every(surface => surface.disposeCalls === 1));
  const readiness = [...run.cardReadyChanges];
  const errors = [...run.cardErrors];
  await act(async () => {
    surfaces.forEach(surface => surface.resolveReady());
    await Promise.all(surfaces.map(surface => surface.ready));
  });
  assert.deepEqual(run.cardReadyChanges, readiness);
  assert.deepEqual(run.cardErrors, errors);
  assert.equal(run.controls.current, null);
});

test('both GPU surfaces must finish loading before cards become visible or report ready', async () => {
  deferSurfaceReady = true;
  const run = harness();
  const meshes = [0, 1].map(index => cardLayout(homeFor(models[0], index as 0 | 1)).mesh);
  await makeReady();
  assert.deepEqual(run.cardReadyChanges, [false]);
  meshes.forEach(mesh => assert.equal(mesh.visible, false));
  await act(async () => { surfaces[0].resolveReady(); await surfaces[0].ready; });
  assert.deepEqual(run.cardReadyChanges, [false]);
  meshes.forEach(mesh => assert.equal(mesh.visible, false));
  run.setCardEffect(DRIF_EFFECTS['swsh6-196']);
  await act(async () => { surfaces[1].resolveReady(); await surfaces[1].ready; });
  settle();
  assert.deepEqual(run.cardReadyChanges, [false, false, true]);
  meshes.forEach(mesh => assert.equal(mesh.visible, true));
  surfaces.forEach(surface => assert.equal(surface.effects.at(-1), DRIF_EFFECTS['swsh6-196']));
  assert.deepEqual(run.errors, []);
});

test('a sealed pack accepts its assigned cards later without recreating the pack and uploads their textures before readiness', async () => {
  deferSurfaceReady = true;
  const run = harness(createMiNoteRevealState(), true, {}, { cardsAvailable: false });
  await makeReady();
  const model = models[0];
  assert.equal(surfaces.length, 0);
  assert.equal(run.cardReadyChanges.includes(true), false);
  run.setCardsAvailable(true);
  assert.equal(models.length, 1);
  assert.equal(models[0], model);
  assert.equal(surfaces.length, 2);
  await act(async () => { surfaces[0].resolveReady(); await surfaces[0].ready; });
  assert.equal(run.cardReadyChanges.includes(true), false);
  await act(async () => { surfaces[1].resolveReady(); await surfaces[1].ready; });
  assert.equal(run.cardReadyChanges.includes(true), false);
  settle();
  assert.equal(run.cardReadyChanges.at(-1), true);
  for (const surface of surfaces) {
    for (const name of ['uFront', 'uMask', 'uGrain']) {
      assert.ok(renderers[0].initializedTextures.includes(surface.material.uniforms[name].value));
    }
  }
  run.setCardsAvailable(false);
  assert.equal(run.cardReadyChanges.at(-1), false);
  assert.ok(surfaces.every(surface => surface.disposed));
  assert.equal(model.left.children.length, 0);
  assert.equal(model.right.children.length, 0);
});

for (const stage of ['compile', 'render'] as const) {
  test(`a card shader failure during ${stage} keeps readiness false and exposes a retryable viewer error`, async () => {
    const run = harness(createMiNoteRevealState(), true, {}, { cardsAvailable: false });
    await makeReady();
    renderers[0].shaderFailure = stage;
    run.setCardsAvailable(true);
    await act(async () => {});
    settle();
    assert.equal(run.cardReadyChanges.includes(true), false);
    assert.equal(run.readyChanges.at(-1), false);
    assert.equal(run.errors.length, 1);
    assert.match(run.errors[0].message, /retry/i);
    assert.equal(models[0].sealStarts, 0);
  });
}

test('closed-pack viewing disables activation but preserves sealed 3D rotation without loading card assets', async () => {
  const run = harness(createMiNoteRevealState(), true, {}, { cardsAvailable: false, activationEnabled: false });
  await makeReady();
  for (let tap = 0; tap < 10; tap += 1) act(() => run.controls.current?.activate());
  assert.equal(run.count('activate'), 0);
  assert.equal(models[0].sealStarts, 0);
  assert.equal(surfaces.length, 0);
  assert.equal(soundPreloads, 0);
  assert.equal(soundUnlocks, 0);
  assert.deepEqual(sounds, []);
  act(() => run.controls.current?.navigate(1));
  settle();
  assert.equal(run.state.folderPose, 2);
  assert.equal(run.state.stage, 'sealed');
  const pointer = pointerControls(run);
  pointer.dispatch('pointerdown');
  pointer.dispatch('pointermove', viewportWidth / 2 - 260, viewportHeight / 2);
  pointer.dispatch('pointerup', viewportWidth / 2 - 260, viewportHeight / 2);
  settle();
  assert.equal(run.state.folderPose, 0);
  assert.equal(run.count('activate'), 0);
  assert.equal(surfaces.length, 0);
});

for (const outcome of ['ready', 'failure'] as const) {
  test(`reset ignores late GPU texture ${outcome} from the disposed viewer`, async () => {
    deferSurfaceReady = true;
    const run = harness();
    const previousSurfaces = [...surfaces];
    const previousModel = models[0];
    run.reset();
    const callbacksBefore = [run.events.length, run.readyChanges.length, run.cardReadyChanges.length, run.errors.length];
    await act(async () => {
      previousModel.resolveReady();
      for (const surface of previousSurfaces) {
        if (outcome === 'ready') surface.resolveReady();
        else surface.rejectReady(new Error('Obsolete card failure'));
      }
      await Promise.allSettled([previousModel.ready, ...previousSurfaces.map(surface => surface.ready)]);
    });
    assert.deepEqual([run.events.length, run.readyChanges.length, run.cardReadyChanges.length, run.errors.length], callbacksBefore);
    assert.ok(previousSurfaces.every(surface => surface.disposed));
    assert.equal(run.cardReadyChanges.includes(true), false);
    await act(async () => {
      surfaces.slice(2).forEach(surface => surface.resolveReady());
      await Promise.all(surfaces.slice(2).map(surface => surface.ready));
    });
    await makeReady();
    assert.equal(run.cardReadyChanges.filter(Boolean).length, 1);
    assert.deepEqual(run.errors, []);
  });
}

test('a failed effect can recover to lighting without recreating the pack', async () => {
  deferSurfaceReady = true;
  const run = harness();
  const error = new Error('Card texture unavailable');
  await act(async () => {
    surfaces[0].rejectReady(error);
    await surfaces[0].ready.catch(() => undefined);
  });
  settle();
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.cardErrors, [null, error]);
  assert.deepEqual(run.cardReadyChanges, [false]);
  await act(async () => {
    surfaces[1].resolveReady();
    models[0].resolveReady();
    await Promise.all([surfaces[1].ready, models[0].ready]);
  });
  settle();
  assert.equal(run.readyChanges.includes(true), true);
  assert.equal(run.cardReadyChanges.includes(true), false);
  surfaces.forEach(surface => surface.effectReadiness.set('lighting-only', Promise.resolve()));
  await act(async () => run.setCardEffect(CARD_NFT_2_NEUTRAL_CARD_EFFECT));
  settle();
  assert.equal(renderers.length, 1);
  assert.equal(models.length, 1);
  assert.equal(run.cardErrors.at(-1), null);
  assert.equal(run.cardReadyChanges.at(-1), true);
  assert.equal(frames.size, 0);
  run.view.unmount();
  assert.ok(surfaces.every(surface => surface.disposed));
  assert.ok(renderers.every(renderer => renderer.disposed));
});

test('a stale effect failure does not override a newer ready effect', async () => {
  deferSurfaceReady = true;
  const run = harness();
  await makeReady();
  surfaces.forEach(surface => surface.effectReadiness.set('lighting-only', Promise.resolve()));
  await act(async () => run.setCardEffect(CARD_NFT_2_NEUTRAL_CARD_EFFECT));
  settle();
  const errors = [...run.cardErrors];
  const readiness = [...run.cardReadyChanges];
  await act(async () => {
    surfaces.forEach(surface => surface.rejectReady(new Error('Old effect failed')));
    await Promise.allSettled(surfaces.map(surface => surface.ready));
  });
  assert.deepEqual(run.cardErrors, errors);
  assert.deepEqual(run.cardReadyChanges, readiness);
  assert.equal(run.cardReadyChanges.at(-1), true);
});

test('context loss blocks late GPU texture readiness until a fresh viewer is mounted', async () => {
  deferSurfaceReady = true;
  const run = harness();
  act(() => renderers[0].domElement.dispatchEvent(new window.Event('webglcontextlost', { cancelable: true })));
  await act(async () => {
    surfaces.forEach(surface => surface.resolveReady());
    models[0].resolveReady();
    await Promise.all([models[0].ready, ...surfaces.map(surface => surface.ready)]);
  });
  settle();
  assert.equal(run.errors.length, 1);
  assert.equal(run.readyChanges.includes(true), false);
  assert.equal(run.cardReadyChanges.includes(true), false);
});

for (const cancellation of ['pointercancel', 'lostpointercapture', 'blur', 'hidden'] as const) {
  test(`an inspection press interrupted by ${cancellation} settles and accepts a fresh tap`, async () => {
    setMediaQueryMatches('(prefers-reduced-motion: reduce)', false);
    const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
    await makeReady();
    const pointer = pointerControls(run);
    const home = homeFor(models[0], 0);
    const card = cardLayout(home);
    act(() => run.controls.current!.selectCard(0));
    advanceFrames();
    pointer.dispatch('pointerdown', 490, 300, 'touch');
    advanceFrames();
    assert.equal(document.activeElement, pointer.host);
    assert.ok(pointer.captured.has(1));
    assert.notEqual(card.mesh.rotation.y, 0);
    if (cancellation === 'blur') {
      act(() => window.dispatchEvent(new window.Event('blur')));
    } else if (cancellation === 'hidden') {
      act(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new window.Event('visibilitychange'));
      });
      assert.equal(frames.size, 0);
      act(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        document.dispatchEvent(new window.Event('visibilitychange'));
      });
    } else pointer.dispatch(cancellation, 490, 300, 'touch');
    pointer.dispatch('pointerup', 490, 300, 'touch');
    act(() => pointer.host.dispatchEvent(new window.MouseEvent('click', { bubbles: true, detail: 1 })));
    advanceFrames();
    assert.equal(pointer.captured.size, 0);
    assert.equal(run.state.cardStage, 'inspecting');
    assert.equal(run.count('return-card'), 0);
    assert.equal(card.mesh.rotation.x, 0);
    assert.equal(card.mesh.rotation.y, 0);
    pointer.tap('touch');
    act(() => pointer.host.dispatchEvent(new window.MouseEvent('click', { bubbles: true, detail: 1 })));
    advanceFrames();
    assert.equal(run.count('return-card'), 1);
    assert.equal(run.state.cardStage, 'pocket');
    assertHome(home);
  });
}

test('secondary and non-left inspection pointers cannot replace or finish the active press', async () => {
  const run = harness({ ...createMiNoteRevealState(), stage: 'interactive', ready: true, taps: 4, folderPose: 1 });
  await makeReady();
  const pointer = pointerControls(run);
  act(() => run.controls.current!.selectCard(1));
  settle();
  for (const overrides of [{ isPrimary: false }, { button: 2 }]) {
    pointer.dispatch('pointerdown', 450, 350, 'touch', overrides);
    pointer.dispatch('pointerup', 450, 350, 'touch', overrides);
    assert.equal(pointer.captured.size, 0);
  }
  pointer.dispatch('pointerdown', 450, 350, 'touch');
  for (const overrides of [{ pointerId: 2, isPrimary: false }, { pointerId: 3 }]) {
    pointer.dispatch('pointerdown', 450, 350, 'touch', overrides);
    pointer.dispatch('pointermove', 530, 350, 'touch', overrides);
    pointer.dispatch('pointerup', 530, 350, 'touch', overrides);
    pointer.dispatch('pointercancel', 530, 350, 'touch', overrides);
    assert.deepEqual([...pointer.captured], [1]);
  }
  assert.equal(run.count('return-card'), 0);
  assert.equal(run.state.cardStage, 'inspecting');
  pointer.dispatch('pointerup', 450, 350, 'touch');
  settle();
  assert.equal(pointer.captured.size, 0);
  assert.equal(run.count('return-card'), 1);
  assert.equal(run.state.cardStage, 'pocket');
});
