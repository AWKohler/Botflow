/**
 * The stage's WebGL layer: a slow aurora with drifting dust in every scene,
 * and the celebration (fireworks, confetti, light rays) on top of it.
 *
 * Loaded on demand (it pulls in three.js), and never touched during server
 * rendering: everything is created by createStageFx(), called from an effect.
 *
 * How it stays cheap:
 *  - sparks and confetti are instanced quads whose motion is a closed form
 *    evaluated in the vertex shader; the CPU only writes a particle's launch
 *    state once, into a ring buffer with a fixed budget;
 *  - bloom only runs while something bright is on screen;
 *  - the device pixel ratio is capped at 2 and stepped down if frames run long;
 *  - the loop stops while the tab is hidden.
 */
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  DynamicDrawUsage,
  HalfFloatType,
  InstancedBufferGeometry,
  InstancedInterleavedBuffer,
  InterleavedBufferAttribute,
  Mesh,
  PerspectiveCamera,
  Points,
  Scene,
  ShaderMaterial,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import { BloomEffect, EffectComposer, EffectPass, RenderPass } from 'postprocessing';
import {
  BACKDROP_FRAG,
  BACKDROP_VERT,
  CONFETTI_FRAG,
  CONFETTI_VERT,
  DUST_FRAG,
  DUST_VERT,
  SPARK_FRAG,
  SPARK_VERT,
} from './shaders';

export interface FxMood {
  /** 0 = cobalt, 1 = the amber of the final stretch. */
  warmth: number;
  /** How bright the aurora is, 0 → 1. */
  energy: number;
  /** Darken the whole layer (behind a slide), 0 → 1. */
  dim: number;
  /** Light rays behind the winner's name, 0 → 1. */
  rays: number;
  /** Where the rays and the spotlight are centred, 0 (bottom) → 1 (top). */
  centerY: number;
}

export type CelebrationKind = 'victory' | 'timesup';

export interface StageFx {
  setMood(mood: Partial<FxMood>): void;
  /** The drumroll: the light closes in over `seconds` while embers rise. */
  setSuspense(on: boolean, seconds?: number): void;
  /** One pulse of the whole backdrop (the last minute's heartbeat). */
  beat(strength?: number): void;
  celebrate(kind: CelebrationKind): void;
  /** Draw a few times a second only: the layer is mostly covered. */
  setThrottled(on: boolean): void;
  dispose(): void;
}

export interface StageFxHooks {
  onContextLost(): void;
  onContextRestored(): void;
}

type RGB = readonly [number, number, number];

const FOV = 50;
/** The view is 10 world units tall at z = 0. */
const HALF_H = 5;
const CAM_Z = HALF_H / Math.tan((FOV * Math.PI) / 360);
const STRIDE = 20;
const SPARK_BUDGET = 16384;
const CONFETTI_BUDGET = 2048;
const DUST_COUNT = 520;
const MAX_PIXEL_RATIO = 2;

const rnd = Math.random;
const range = (lo: number, hi: number) => lo + (hi - lo) * rnd();

/** sRGB hex → linear components, optionally brightened past 1 for the bloom. */
function lin(hex: number, gain = 1): RGB {
  const c = new Color(hex);
  return [c.r * gain, c.g * gain, c.b * gain];
}

const INK = {
  gold: lin(0xffc24a, 2.6),
  white: lin(0xfff1dc, 2.2),
  cobalt: lin(0x3f6dff, 4.2),
  periwinkle: lin(0x8aa6ff, 3),
  cyan: lin(0x4de3ff, 2.6),
  magenta: lin(0xff4fa8, 3),
  red: lin(0xff4a36, 3.2),
  green: lin(0x5cff9a, 2.2),
  violet: lin(0xa070ff, 3.4),
  orange: lin(0xff8a2b, 2.8),
  ember: lin(0xff9a3c, 1.3),
} as const;

/** [stars, pistil] pairs. Brand colours first; the rest keep it a firework show. */
const VICTORY_SHELLS: readonly (readonly [RGB, RGB])[] = [
  [INK.gold, INK.white],
  [INK.periwinkle, INK.white],
  [INK.cobalt, INK.cyan],
  [INK.white, INK.gold],
  [INK.magenta, INK.gold],
  [INK.cyan, INK.white],
  [INK.violet, INK.periwinkle],
  [INK.gold, INK.cobalt],
  [INK.green, INK.white],
  [INK.red, INK.gold],
];
const TIMESUP_SHELLS: readonly (readonly [RGB, RGB])[] = [
  [INK.orange, INK.gold],
  [INK.red, INK.gold],
  [INK.white, INK.orange],
  [INK.gold, INK.white],
  [INK.magenta, INK.orange],
];
const PAPER: readonly RGB[] = [
  lin(0x1d52f1),
  lin(0x8aa6ff),
  lin(0xffffff),
  lin(0xffd166),
  lin(0xff4fa3),
  lin(0x35d0ff),
  lin(0x3d6bff),
];

type ShellKind = 'peony' | 'chrysanthemum' | 'willow' | 'ring' | 'palm' | 'crackle';
/** What a show draws from: mostly round breaks, one willow so it stays special. */
const SHELL_BAG: readonly ShellKind[] = [
  'peony', 'chrysanthemum', 'ring', 'peony', 'palm', 'crackle',
  'chrysanthemum', 'ring', 'peony', 'crackle', 'palm', 'chrysanthemum', 'willow',
];

function shuffled<T>(items: readonly T[]): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** A fixed pool of instances, written as a ring: the oldest is overwritten first. */
class InstancePool {
  readonly data: Float32Array;
  readonly buffer: InstancedInterleavedBuffer;
  readonly geometry: InstancedBufferGeometry;
  /** Latest moment any instance in the pool is still alive. */
  lastDeath = 0;
  private cursor = 0;
  private used = 0;
  private lo = Infinity;
  private hi = -1;
  private wrapped = false;

  constructor(
    private readonly capacity: number,
    names: readonly [string, string, string, string, string],
    corners: readonly number[],
  ) {
    this.data = new Float32Array(capacity * STRIDE);
    this.buffer = new InstancedInterleavedBuffer(this.data, STRIDE, 1);
    this.buffer.setUsage(DynamicDrawUsage);
    this.geometry = new InstancedBufferGeometry();
    this.geometry.setAttribute('position', new BufferAttribute(new Float32Array(corners), 3));
    this.geometry.setIndex([0, 1, 2, 0, 2, 3]);
    names.forEach((name, i) => {
      this.geometry.setAttribute(name, new InterleavedBufferAttribute(this.buffer, 4, i * 4));
    });
    this.geometry.instanceCount = 0;
  }

  /** Claim the next slot; returns its offset into `data`. */
  claim(birth: number, life: number): number {
    const index = this.cursor;
    this.cursor = (this.cursor + 1) % this.capacity;
    if (this.cursor === 0) this.wrapped = true;
    if (this.used < this.capacity) this.used += 1;
    if (index < this.lo) this.lo = index;
    if (index > this.hi) this.hi = index;
    if (birth + life > this.lastDeath) this.lastDeath = birth + life;
    return index * STRIDE;
  }

  /** Send what changed this frame to the GPU. */
  flush() {
    if (this.hi < 0) return;
    if (!this.wrapped) this.buffer.addUpdateRange(this.lo * STRIDE, (this.hi - this.lo + 1) * STRIDE);
    this.buffer.needsUpdate = true;
    this.geometry.instanceCount = this.used;
    this.lo = Infinity;
    this.hi = -1;
    this.wrapped = false;
  }

  clear() {
    this.data.fill(0);
    this.buffer.clearUpdateRanges();
    this.buffer.needsUpdate = true;
    this.cursor = 0;
    this.used = 0;
    this.lastDeath = 0;
    this.lo = Infinity;
    this.hi = -1;
    this.wrapped = false;
    this.geometry.instanceCount = 0;
  }

  dispose() {
    this.geometry.dispose();
  }
}

/** Uniformly random direction. */
function onSphere(out: Vector3): Vector3 {
  const z = rnd() * 2 - 1;
  const a = rnd() * Math.PI * 2;
  const r = Math.sqrt(1 - z * z);
  return out.set(r * Math.cos(a), r * Math.sin(a), z);
}

class Engine implements StageFx {
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(FOV, 16 / 9, 0.1, 60);
  private composer: EffectComposer | null = null;
  private bloomOn = false;

  private readonly backdropGeometry = new BufferGeometry();
  private readonly backdropMaterial: ShaderMaterial;
  private readonly dustGeometry = new BufferGeometry();
  private readonly dustMaterial: ShaderMaterial;
  private readonly sparks: InstancePool;
  private readonly sparkMaterial: ShaderMaterial;
  private readonly sparkMesh: Mesh;
  private readonly confetti: InstancePool;
  private readonly confettiMaterial: ShaderMaterial;
  private readonly confettiMesh: Mesh;

  private readonly resolution = new Vector2(1, 1);
  private readonly flashPos = new Vector2(0.5, 0.5);
  private readonly flashColor = new Color(1, 1, 1);
  private readonly scratch = new Vector3();
  private readonly scratch2 = new Vector3();
  private readonly scratch3 = new Vector3();

  private readonly target: FxMood = { warmth: 0, energy: 0.5, dim: 0, rays: 0, centerY: 0.5 };
  private readonly mood: FxMood = { warmth: 0, energy: 0.5, dim: 0, rays: 0, centerY: 0.5 };
  private suspense = false;
  private suspenseProgress = 0;
  private suspenseSeconds = 4.5;
  private spot = 0;
  private emberDebt = 0;
  private flash = 0;
  private pulse = 0;

  /** The aurora's clock: runs for the whole event. */
  private time = rnd() * 400;
  /** The particles' clock: restarts whenever nothing is in the air, so it stays small and precise. */
  private fxTime = 0;
  private queue: { at: number; run: () => void }[] = [];

  private raf = 0;
  private last = 0;
  private carry = 0;
  private skipped = 0;
  private throttled = false;
  private running = false;
  private disposed = false;
  private contextLost = false;

  private aspect = 16 / 9;
  private scale = 1;
  private frameAverage = 1 / 60;
  private slowFrames = 0;

  private readonly observer: ResizeObserver | null;

  constructor(
    private readonly host: HTMLElement,
    private readonly hooks: StageFxHooks,
  ) {
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block';
    // Asking for the context ourselves lets a machine without WebGL fail
    // quietly; three would log an error before throwing.
    const context = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: true,
      stencil: false,
      premultipliedAlpha: true,
      powerPreference: 'high-performance',
    });
    if (!context) throw new Error('WebGL 2 is not available');
    this.canvas = canvas;
    this.renderer = new WebGLRenderer({ canvas, context, antialias: false, alpha: false, stencil: false });
    this.renderer.setClearColor(0x04060d, 1);
    this.camera.position.set(0, 0, CAM_Z);

    this.backdropGeometry.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.backdropMaterial = new ShaderMaterial({
      vertexShader: BACKDROP_VERT,
      fragmentShader: BACKDROP_FRAG,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uTime: { value: 0 },
        uAspect: { value: this.aspect },
        uWarm: { value: 0 },
        uEnergy: { value: 0.5 },
        uDim: { value: 0 },
        uSpot: { value: 0 },
        uRays: { value: 0 },
        uBeat: { value: 0 },
        uFlash: { value: 0 },
        uDither: { value: 1.5 },
        uCenter: { value: new Vector2(0.5, 0.5) },
        uFlashPos: { value: this.flashPos },
        uFlashColor: { value: this.flashColor },
        uDeep: { value: new Color(0x060914) },
        uCoolA: { value: new Color(0x1d52f1) },
        uCoolB: { value: new Color(0x8aa6ff) },
        uCoolC: { value: new Color(0x6a4dff) },
        uWarmA: { value: new Color(0xff6a1f) },
        uWarmB: { value: new Color(0xffc56b) },
        uWarmC: { value: new Color(0xff3d6e) },
        uGold: { value: new Color(0xffd27a) },
      },
    });
    const backdrop = new Mesh(this.backdropGeometry, this.backdropMaterial);
    backdrop.frustumCulled = false;
    backdrop.renderOrder = -10;
    this.scene.add(backdrop);

    const dustPositions = new Float32Array(DUST_COUNT * 3);
    const dustSeeds = new Float32Array(DUST_COUNT * 3);
    for (let i = 0; i < DUST_COUNT; i++) {
      dustPositions[i * 3] = range(-20, 20);
      dustPositions[i * 3 + 1] = range(-7, 7);
      dustPositions[i * 3 + 2] = range(-10, 3);
      dustSeeds[i * 3] = rnd();
      dustSeeds[i * 3 + 1] = 0.03 + Math.pow(rnd(), 3) * 0.1;
      dustSeeds[i * 3 + 2] = range(0.02, 0.09);
    }
    this.dustGeometry.setAttribute('position', new BufferAttribute(dustPositions, 3));
    this.dustGeometry.setAttribute('aSeed', new BufferAttribute(dustSeeds, 3));
    this.dustMaterial = new ShaderMaterial({
      vertexShader: DUST_VERT,
      fragmentShader: DUST_FRAG,
      blending: AdditiveBlending,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uTime: { value: 0 },
        uScale: { value: 1 },
        uGain: { value: 0.45 },
        uTintA: { value: new Color(0x8aa6ff) },
        uTintB: { value: new Color(0xffffff) },
      },
    });
    const dust = new Points(this.dustGeometry, this.dustMaterial);
    dust.frustumCulled = false;
    dust.renderOrder = -5;
    this.scene.add(dust);

    this.confetti = new InstancePool(CONFETTI_BUDGET, ['cA', 'cB', 'cC', 'cD', 'cE'], [-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]);
    this.confettiMaterial = new ShaderMaterial({
      vertexShader: CONFETTI_VERT,
      fragmentShader: CONFETTI_FRAG,
      side: DoubleSide,
      uniforms: { uTime: { value: 0 } },
    });
    this.confettiMesh = new Mesh(this.confetti.geometry, this.confettiMaterial);
    this.confettiMesh.frustumCulled = false;
    this.confettiMesh.visible = false;
    this.scene.add(this.confettiMesh);

    this.sparks = new InstancePool(SPARK_BUDGET, ['aA', 'aB', 'aC', 'aD', 'aE'], [0, -1, 0, 1, -1, 0, 1, 1, 0, 0, 1, 0]);
    this.sparkMaterial = new ShaderMaterial({
      vertexShader: SPARK_VERT,
      fragmentShader: SPARK_FRAG,
      blending: AdditiveBlending,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      side: DoubleSide,
      uniforms: { uTime: { value: 0 }, uRes: { value: this.resolution } },
    });
    this.sparkMesh = new Mesh(this.sparks.geometry, this.sparkMaterial);
    this.sparkMesh.frustumCulled = false;
    this.sparkMesh.renderOrder = 5;
    this.sparkMesh.visible = false;
    this.scene.add(this.sparkMesh);

    this.setUpBloom();

    host.appendChild(canvas);
    canvas.addEventListener('webglcontextlost', this.onContextLost);
    canvas.addEventListener('webglcontextrestored', this.onContextRestored);
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('resize', this.resize);
    this.observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(this.resize);
    this.observer?.observe(host);
    this.resize();
    this.start();
  }

  /** Bloom needs a float buffer to keep the sparks' brightness; without one the layer draws directly. */
  private setUpBloom() {
    const gl = this.renderer.getContext();
    if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) return;
    try {
      const composer = new EffectComposer(this.renderer, { frameBufferType: HalfFloatType, multisampling: 0 });
      composer.addPass(new RenderPass(this.scene, this.camera));
      const bloom = new BloomEffect({
        mipmapBlur: true,
        luminanceThreshold: 0.6,
        luminanceSmoothing: 0.25,
        intensity: 1.25,
        radius: 0.78,
        levels: 6,
      });
      const pass = new EffectPass(this.camera, bloom);
      pass.dithering = true;
      composer.addPass(pass);
      this.composer = composer;
      this.bloomOn = true;
    } catch {
      this.composer = null;
      this.bloomOn = false;
    }
  }

  /* -------------------------------- public -------------------------------- */

  setMood(mood: Partial<FxMood>) {
    Object.assign(this.target, mood);
  }

  setSuspense(on: boolean, seconds = 4.5) {
    if (on) {
      this.wake();
      this.suspenseProgress = 0;
      this.suspenseSeconds = Math.max(0.5, seconds);
    }
    this.suspense = on;
  }

  beat(strength = 1) {
    this.pulse = Math.max(this.pulse, strength);
  }

  setThrottled(on: boolean) {
    this.throttled = on;
  }

  celebrate(kind: CelebrationKind) {
    if (this.disposed) return;
    this.wake();
    // A replay starts the show again; what is already in the air burns out.
    this.queue = [];
    if (kind === 'victory') this.victory();
    else this.timesUp();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    this.queue = [];
    this.observer?.disconnect();
    window.removeEventListener('resize', this.resize);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    this.backdropGeometry.dispose();
    this.backdropMaterial.dispose();
    this.dustGeometry.dispose();
    this.dustMaterial.dispose();
    this.sparks.dispose();
    this.sparkMaterial.dispose();
    this.confetti.dispose();
    this.confettiMaterial.dispose();
    this.composer?.dispose();
    this.composer = null;
    this.renderer.dispose();
    // Browsers cap live WebGL contexts; give this one back now rather than at GC.
    this.renderer.forceContextLoss();
    this.canvas.remove();
  }

  /* --------------------------------- loop --------------------------------- */

  private start() {
    if (this.running || this.disposed || this.contextLost || document.visibilityState === 'hidden') return;
    this.running = true;
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  private stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  private onVisibility = () => {
    if (document.visibilityState === 'hidden') this.stop();
    else this.start();
  };

  private onContextLost = (event: Event) => {
    event.preventDefault();
    this.contextLost = true;
    this.stop();
    this.hooks.onContextLost();
  };

  private onContextRestored = () => {
    this.contextLost = false;
    this.start();
    this.hooks.onContextRestored();
  };

  private resize = () => {
    if (this.disposed) return;
    const width = this.host.clientWidth;
    const height = this.host.clientHeight;
    if (width < 2 || height < 2) return;
    const ratio = Math.max(0.6, Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO) * this.scale);
    this.renderer.setPixelRatio(ratio);
    if (this.composer) this.composer.setSize(width, height, false);
    else this.renderer.setSize(width, height, false);
    this.renderer.getDrawingBufferSize(this.resolution);
    this.aspect = width / height;
    this.camera.aspect = this.aspect;
    this.camera.updateProjectionMatrix();
    this.backdropMaterial.uniforms.uAspect.value = this.aspect;
    this.dustMaterial.uniforms.uScale.value = 0.5 * this.resolution.y * this.camera.projectionMatrix.elements[5];
  };

  private airborne(): boolean {
    return (
      this.suspense ||
      this.queue.length > 0 ||
      this.fxTime < this.sparks.lastDeath ||
      this.fxTime < this.confetti.lastDeath
    );
  }

  /** Get the particle clock ready for new particles. */
  private wake() {
    if (!this.airborne() && this.fxTime !== 0) this.resetParticles();
  }

  private resetParticles() {
    this.fxTime = 0;
    this.sparks.clear();
    this.confetti.clear();
  }

  private frame = (now: number) => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.frame);
    const elapsed = (now - this.last) / 1000;
    this.last = now;
    const active = this.airborne();
    if (this.throttled && !active) {
      this.skipped = (this.skipped + 1) % 3;
      if (this.skipped !== 0) {
        this.carry += elapsed;
        return;
      }
    }
    const dt = Math.min(elapsed + this.carry, 0.1);
    this.carry = 0;
    this.step(dt, active);
    this.draw(dt, active);
    this.measure(elapsed, active);
  };

  private step(dt: number, active: boolean) {
    this.time += dt;
    const ease = 1 - Math.exp(-dt * 1.6);
    const mood = this.mood;
    const target = this.target;
    mood.warmth += (target.warmth - mood.warmth) * ease;
    mood.energy += (target.energy - mood.energy) * ease;
    mood.dim += (target.dim - mood.dim) * ease;
    mood.centerY += (target.centerY - mood.centerY) * ease;
    // The rays arrive fast (the reveal) and leave slowly.
    mood.rays += (target.rays - mood.rays) * (1 - Math.exp(-dt * (target.rays > mood.rays ? 5 : 1.2)));

    if (this.suspense) {
      this.suspenseProgress = Math.min(1, this.suspenseProgress + dt / this.suspenseSeconds);
      const p = this.suspenseProgress;
      this.spot += (p * p * (3 - 2 * p) - this.spot) * (1 - Math.exp(-dt * 6));
    } else {
      this.spot += (0 - this.spot) * (1 - Math.exp(-dt * 7));
    }
    this.flash *= Math.exp(-dt * 5.5);
    this.pulse *= Math.exp(-dt * 4);

    if (active) {
      this.fxTime += dt;
      while (this.queue.length > 0 && this.queue[0].at <= this.fxTime) {
        const job = this.queue.shift();
        job?.run();
      }
      if (this.suspense) this.emitEmbers(dt);
    } else if (this.fxTime !== 0) {
      this.resetParticles();
    }
    this.sparks.flush();
    this.confetti.flush();
  }

  private draw(dt: number, active: boolean) {
    const mood = this.mood;
    const u = this.backdropMaterial.uniforms;
    u.uTime.value = this.time;
    u.uWarm.value = mood.warmth;
    u.uEnergy.value = mood.energy;
    u.uDim.value = mood.dim;
    u.uRays.value = mood.rays;
    u.uSpot.value = this.spot;
    u.uBeat.value = this.pulse;
    u.uFlash.value = this.flash;
    (u.uCenter.value as Vector2).set(0.5, mood.centerY);
    this.dustMaterial.uniforms.uTime.value = this.time;
    this.dustMaterial.uniforms.uGain.value = 0.45 * (1 - 0.5 * mood.dim);
    this.sparkMaterial.uniforms.uTime.value = this.fxTime;
    this.confettiMaterial.uniforms.uTime.value = this.fxTime;
    this.sparkMesh.visible = this.fxTime < this.sparks.lastDeath;
    this.confettiMesh.visible = this.fxTime < this.confetti.lastDeath;

    const bloom = this.composer && this.bloomOn && (active || mood.rays > 0.01 || this.flash > 0.01);
    u.uDither.value = bloom ? 0 : 1.5;
    if (bloom) this.composer?.render(dt);
    else this.renderer.render(this.scene, this.camera);
  }

  /** Step the resolution down, then drop bloom, if the machine can't keep up. */
  private measure(elapsed: number, active: boolean) {
    if (elapsed > 0.1 || (this.throttled && !active)) {
      this.slowFrames = 0;
      return;
    }
    this.frameAverage = this.frameAverage * 0.95 + elapsed * 0.05;
    if (this.frameAverage > 0.023) this.slowFrames += 1;
    else this.slowFrames = Math.max(0, this.slowFrames - 2);
    if (this.slowFrames < 150) return;
    this.slowFrames = 0;
    this.frameAverage = 1 / 60;
    if (this.scale > 0.6) {
      this.scale = Math.max(0.5, this.scale * 0.75);
      this.resize();
    } else if (this.bloomOn) {
      this.bloomOn = false;
    }
  }

  /* ------------------------------- particles ------------------------------ */

  private schedule(delay: number, run: () => void) {
    this.queue.push({ at: this.fxTime + delay, run });
    this.queue.sort((a, b) => a.at - b.at);
  }

  private halfWidth(z: number): number {
    return (HALF_H * this.aspect * (CAM_Z - z)) / CAM_Z;
  }

  private spark(
    x: number, y: number, z: number, birth: number,
    vx: number, vy: number, vz: number, life: number,
    color: RGB, gain: number, size: number,
    drag: number, gravity: number, trail: number,
    twinkle: number, boost: number, cooling: number,
  ) {
    const d = this.sparks.data;
    const o = this.sparks.claim(birth, life);
    d[o] = x; d[o + 1] = y; d[o + 2] = z; d[o + 3] = birth;
    d[o + 4] = vx; d[o + 5] = vy; d[o + 6] = vz; d[o + 7] = life;
    d[o + 8] = color[0] * gain; d[o + 9] = color[1] * gain; d[o + 10] = color[2] * gain; d[o + 11] = size;
    d[o + 12] = drag; d[o + 13] = gravity; d[o + 14] = trail; d[o + 15] = rnd();
    d[o + 16] = twinkle; d[o + 17] = boost; d[o + 18] = cooling; d[o + 19] = 0;
  }

  private paper(x: number, y: number, z: number, birth: number, vx: number, vy: number, vz: number, life: number) {
    const d = this.confetti.data;
    const o = this.confetti.claim(birth, life);
    const color = PAPER[Math.floor(rnd() * PAPER.length)];
    d[o] = x; d[o + 1] = y; d[o + 2] = z; d[o + 3] = birth;
    d[o + 4] = vx; d[o + 5] = vy; d[o + 6] = vz; d[o + 7] = life;
    d[o + 8] = color[0]; d[o + 9] = color[1]; d[o + 10] = color[2]; d[o + 11] = range(0.15, 0.27);
    d[o + 12] = rnd() * Math.PI * 2; d[o + 13] = rnd() * Math.PI * 2;
    d[o + 14] = range(5, 13) * (rnd() < 0.5 ? -1 : 1); d[o + 15] = range(1.5, 3.5);
    d[o + 16] = range(2.2, 3.8); d[o + 17] = range(0.15, 0.5); d[o + 18] = range(0.45, 0.9); d[o + 19] = rnd();
  }

  /** Light the sky where something went off. */
  private flashAt(x: number, y: number, z: number, color: RGB, amount: number) {
    const v = this.scratch.set(x, y, z).project(this.camera);
    this.flashPos.set(v.x * 0.5 + 0.5, v.y * 0.5 + 0.5);
    const peak = Math.max(color[0], color[1], color[2], 0.001);
    this.flashColor.setRGB(color[0] / peak, color[1] / peak, color[2] / peak);
    this.flash = Math.max(this.flash, amount);
    this.spark(x, y, z, this.fxTime, 0, 0, 0, 0.24, color, 0.2, 0.45, 1, 0, 0, 0, 1.2, 0);
  }

  /** Embers rising toward the light while the room waits. */
  private emitEmbers(dt: number) {
    const p = this.suspenseProgress;
    this.emberDebt += dt * (40 + 200 * p);
    const t = this.fxTime;
    while (this.emberDebt >= 1) {
      this.emberDebt -= 1;
      const z = range(-3, 1.5);
      const x = range(-1, 1) * this.halfWidth(z);
      const color = rnd() < 0.6 ? INK.gold : INK.periwinkle;
      this.spark(
        x, -HALF_H * 1.12, z, t,
        -x * range(0.08, 0.2), range(1.6, 3.4) * (1 + p), 0, range(2.2, 3.6),
        color, 0.55, range(0.018, 0.034),
        0.35, -0.7, 0.12,
        0.6, 0, 0.3,
      );
    }
  }

  /**
   * A rocket: its flight is solved so that it reaches `target` after its
   * fuse, leaving embers along the way, and its shell opens there.
   */
  private rocket(delay: number, x0: number, tx: number, ty: number, tz: number, kind: ShellKind, colors: readonly [RGB, RGB], size: number) {
    this.schedule(delay, () => {
      const t = this.fxTime;
      const fuse = range(0.85, 1.2);
      const drag = 0.7;
      const gravity = 2.8;
      const terminal = -gravity / drag;
      const y0 = -HALF_H * (CAM_Z - tz) / CAM_Z - 0.3;
      const k = drag / (1 - Math.exp(-drag * fuse));
      const vx = (tx - x0) * k;
      const vy = terminal + (ty - y0 - terminal * fuse) * k;
      this.spark(x0, y0, tz, t, vx, vy, 0, fuse, INK.white, 0.9, 0.04, drag, gravity, 0.2, 0, 0, 0);
      const embers = 26;
      for (let i = 0; i < embers; i++) {
        const at = (fuse * (i + rnd())) / embers;
        const e = (1 - Math.exp(-drag * at)) / drag;
        this.spark(
          x0 + vx * e, y0 + (vy - terminal) * e + terminal * at, tz, t + at,
          range(-0.35, 0.35), range(-0.9, -0.2), range(-0.3, 0.3), range(0.3, 0.75),
          INK.ember, 1, range(0.016, 0.026),
          3, 1.6, 0.05,
          0.5, 0, 1,
        );
      }
      this.schedule(fuse, () => this.shell(kind, tx, ty, tz, colors[0], colors[1], size));
    });
  }

  private shell(kind: ShellKind, x: number, y: number, z: number, stars: RGB, pistil: RGB, size: number) {
    const t = this.fxTime;
    const dir = this.scratch2;
    this.flashAt(x, y, z, stars, 0.55 + 0.35 * size);

    if (kind === 'willow') {
      for (let i = 0; i < 230; i++) {
        onSphere(dir);
        const speed = 4.6 * size * range(0.75, 1.1);
        this.spark(x, y, z, t, dir.x * speed, dir.y * speed, dir.z * speed, range(2.6, 3.7), INK.gold, 1, 0.034, 1, 3, 0.65, 0.35, 0.8, 1);
      }
      return;
    }

    if (kind === 'palm') {
      for (let arm = 0; arm < 12; arm++) {
        onSphere(dir);
        dir.y = Math.abs(dir.y) * 0.6 + 0.25;
        dir.normalize();
        for (let j = 0; j < 16; j++) {
          const speed = 7.4 * size * (0.5 + (0.5 * j) / 16) * range(0.97, 1.03);
          this.spark(
            x, y, z, t,
            dir.x * speed + range(-0.12, 0.12), dir.y * speed + range(-0.12, 0.12), dir.z * speed, range(1.5, 2.3),
            j > 11 ? stars : INK.gold, 1, 0.04,
            1.7, 3, 0.5,
            0.25, 1.2, 0.9,
          );
        }
      }
      return;
    }

    if (kind === 'ring') {
      const normal = onSphere(this.scratch3);
      normal.z = Math.abs(normal.z) * 0.5 + 0.5;
      normal.normalize();
      const axisU = dir.set(1, 0, 0).cross(normal).normalize();
      const ux = axisU.x, uy = axisU.y, uz = axisU.z;
      const axisV = dir.set(ux, uy, uz).cross(normal).normalize();
      const count = 150;
      for (let i = 0; i < count; i++) {
        const a = (i / count) * Math.PI * 2;
        const speed = 6 * size * range(0.97, 1.03);
        const c = Math.cos(a) * speed;
        const s = Math.sin(a) * speed;
        this.spark(x, y, z, t, ux * c + axisV.x * s, uy * c + axisV.y * s, uz * c + axisV.z * s, range(1.4, 1.9), stars, 1, 0.046, 2, 2.4, 0.12, 0.2, 1.6, 0.7);
      }
    } else {
      const long = kind === 'chrysanthemum';
      const count = long ? 340 : 300;
      const speed = (long ? 6.6 : 6.2) * size;
      for (let i = 0; i < count; i++) {
        onSphere(dir);
        // A thin shell of speeds reads as a crisp sphere, the way a real break does.
        const s = speed * range(0.9, 1.08);
        this.spark(
          x, y, z, t,
          dir.x * s, dir.y * s, dir.z * s, long ? range(1.9, 2.6) : range(1.5, 2.2),
          stars, 1, 0.042,
          long ? 1.7 : 2, 2.6, long ? 0.32 : 0.1,
          long ? 0.9 : 0.15, 1.5, 0.8,
        );
      }
    }

    for (let i = 0; i < 90; i++) {
      onSphere(dir);
      const s = 2.7 * size * range(0.85, 1.1);
      this.spark(x, y, z, t, dir.x * s, dir.y * s, dir.z * s, range(1.1, 1.6), pistil, 1, 0.038, 2, 2.4, 0.08, 0.3, 1.5, 0.5);
    }

    if (kind === 'crackle') {
      for (let i = 0; i < 170; i++) {
        onSphere(dir);
        const r = 2.7 * size * Math.cbrt(rnd());
        this.spark(
          x + dir.x * r, y + dir.y * r - 0.55, z + dir.z * r, t + range(0.9, 1.7),
          range(-0.3, 0.3), range(-0.5, 0.1), 0, range(0.12, 0.34),
          INK.white, 1.4, 0.05,
          1, 1, 0,
          1, 2.5, 0,
        );
      }
    }
  }

  /** A fan of sparks thrown out from behind the name the instant it appears. */
  private starburst(x: number, y: number, z: number, count: number, a: RGB, b: RGB) {
    const t = this.fxTime;
    for (let i = 0; i < count; i++) {
      const angle = rnd() * Math.PI * 2;
      const speed = 3.5 + Math.pow(rnd(), 1.6) * 9.5;
      this.spark(
        x, y, z, t + rnd() * 0.12,
        Math.cos(angle) * speed, Math.sin(angle) * speed * 0.8, range(-1.5, 1.5), range(0.9, 1.7),
        rnd() < 0.6 ? a : b, 0.8, range(0.03, 0.048),
        2.6, 0.9, 0.16,
        0.3, 0.8, 0.6,
      );
    }
    this.flashAt(x, y, z, a, 0.8);
  }

  /** Confetti shot up and inward from a bottom corner. */
  private cannon(side: -1 | 1, count: number, delay: number) {
    const t = this.fxTime + delay;
    const edge = this.halfWidth(1) + 0.3;
    for (let i = 0; i < count; i++) {
      const angle = (range(56, 84) * Math.PI) / 180;
      const speed = range(13, 26);
      this.paper(
        side * edge, -HALF_H - 0.3 + rnd() * 0.3, range(-1, 3), t + rnd() * 0.14,
        -side * Math.cos(angle) * speed * range(0.7, 1.6), Math.sin(angle) * speed, range(-2.5, 2.5),
        range(5.5, 8.5),
      );
    }
  }

  /** Confetti drifting down from above, across the whole width. */
  private rain(count: number, delay: number, seconds: number) {
    const t = this.fxTime + delay;
    for (let i = 0; i < count; i++) {
      const z = range(-3, 4);
      this.paper(
        range(-1.05, 1.05) * this.halfWidth(z), HALF_H * 1.1 + rnd() * 1.4, z, t + rnd() * seconds,
        range(-1.2, 1.2), range(-2, 0), 0,
        range(6, 8),
      );
    }
  }

  private victory() {
    const centerY = (this.target.centerY - 0.5) * 2 * HALF_H;
    this.starburst(0, centerY, -0.5, 320, INK.gold, INK.white);
    this.cannon(-1, 330, 0);
    this.cannon(1, 330, 0);
    this.rain(460, 0.5, 3.4);

    const width = this.halfWidth(-3);
    const launches = [0.05, 0.4, 0.8, 1.2, 1.65, 2.1, 2.55, 3.0, 3.5, 4.0, 4.5, 5.0, 5.5];
    const kinds = shuffled(SHELL_BAG);
    launches.forEach((at, i) => {
      // Alternate sides and walk across, so the sky fills instead of clumping.
      const side = i % 2 === 0 ? -1 : 1;
      const tx = side * width * range(0.18, 0.86);
      const colors = VICTORY_SHELLS[(i + Math.floor(rnd() * 2)) % VICTORY_SHELLS.length];
      this.rocket(at, tx * range(0.5, 0.9), tx, range(1.2, 3.9), range(-5, -1), kinds[i % kinds.length], colors, range(0.85, 1.15));
    });

    // Finale: a chord of shells across the sky, a gold willow over the middle.
    const finale = 6.3;
    for (let i = 0; i < 5; i++) {
      const tx = width * (-0.8 + 0.4 * i);
      const colors = VICTORY_SHELLS[i % 4];
      this.rocket(finale + i * 0.06, tx * 0.8, tx, range(2, 3.6), range(-4, -2), i % 2 === 0 ? 'chrysanthemum' : 'peony', colors, 1.15);
    }
    this.rocket(finale + 0.7, 0, 0, 3.4, -3, 'willow', VICTORY_SHELLS[0], 1.35);
    this.schedule(finale + 0.9, () => {
      this.cannon(-1, 180, 0);
      this.cannon(1, 180, 0);
      this.rain(240, 0, 2.2);
    });
  }

  private timesUp() {
    this.flashAt(0, 0.5, -1, INK.orange, 0.9);
    this.cannon(-1, 150, 0);
    this.cannon(1, 150, 0);
    const width = this.halfWidth(-3);
    const kinds = shuffled(SHELL_BAG.filter((kind) => kind !== 'willow'));
    [0, 0.3, 0.65, 1.05, 1.5].forEach((at, i) => {
      const tx = width * (-0.7 + 0.35 * i) * range(0.85, 1.1);
      const colors = TIMESUP_SHELLS[i % TIMESUP_SHELLS.length];
      this.rocket(at, tx * 0.8, tx, range(1.6, 3.6), range(-4, -1.5), kinds[i], colors, range(0.9, 1.1));
    });
  }
}

/**
 * Mount the layer inside `host` (which it fills). Throws if WebGL can't be
 * had; the caller falls back to the CSS backdrop.
 */
export function createStageFx(host: HTMLElement, hooks: StageFxHooks): StageFx {
  return new Engine(host, hooks);
}
