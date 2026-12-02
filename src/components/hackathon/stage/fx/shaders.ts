/**
 * GLSL for the stage's WebGL layer. Every fragment shader works in linear
 * light and ends with three's colorspace chunk, so the same shader is right
 * both when drawn straight to the screen and when drawn into the bloom
 * pipeline's linear buffer.
 */

/* ------------------------------- background ------------------------------- */

export const BACKDROP_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export const BACKDROP_FRAG = /* glsl */ `
varying vec2 vUv;
uniform float uTime;
uniform float uAspect;
uniform float uWarm;
uniform float uEnergy;
uniform float uDim;
uniform float uSpot;
uniform float uRays;
uniform float uBeat;
uniform float uFlash;
uniform float uDither;
uniform vec2 uCenter;
uniform vec2 uFlashPos;
uniform vec3 uFlashColor;
uniform vec3 uDeep;
uniform vec3 uCoolA;
uniform vec3 uCoolB;
uniform vec3 uCoolC;
uniform vec3 uWarmA;
uniform vec3 uWarmB;
uniform vec3 uWarmC;
uniform vec3 uGold;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm(vec2 p) {
  float sum = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 4; i++) {
    sum += amp * vnoise(p);
    p = p * 2.03 + vec2(17.1, 9.2);
    amp *= 0.5;
  }
  return sum;
}

void main() {
  vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
  float t = uTime;
  vec3 cA = mix(uCoolA, uWarmA, uWarm);
  vec3 cB = mix(uCoolB, uWarmB, uWarm);
  vec3 cC = mix(uCoolC, uWarmC, uWarm);

  // Near-black base, lifted a little toward the horizon at the bottom.
  vec3 col = uDeep * (0.5 + 0.7 * smoothstep(1.0, 0.0, vUv.y));

  // Aurora: one noise field warped by two slower ones, so the curtains fold
  // and drift instead of scrolling.
  vec2 q = vec2(
    fbm(p * 0.9 + vec2(0.0, t * 0.021)),
    fbm(p * 0.9 + vec2(5.2, -t * 0.017))
  );
  vec2 w = p * vec2(0.95, 1.5) + 1.9 * q + vec2(t * 0.012, 0.0);
  float n = fbm(w);
  float n2 = fbm(w * 1.7 + 3.1);
  float band = smoothstep(0.4, 0.8, n);
  float fine = smoothstep(0.35, 0.9, n2);
  float lift = 0.6 + 0.4 * uEnergy;
  col += cA * band * (0.24 + 0.2 * fine) * lift;
  col += cB * band * fine * fine * 0.1 * lift;
  col += cC * smoothstep(0.55, 0.95, n2) * (1.0 - band) * 0.045 * lift;
  col += cA * exp(-pow(vUv.y / 0.35, 2.0)) * 0.045;
  col += cA * n * n * 0.07 * lift;

  vec2 c = (uCenter - 0.5) * vec2(uAspect, 1.0);
  vec2 d = p - c;
  float r = length(d);

  // The reveal: slow shafts of light fanning out from behind the name.
  if (uRays > 0.001) {
    float ang = atan(d.y, d.x);
    float a1 = 0.5 + 0.5 * sin(ang * 5.0 + t * 0.23);
    float a2 = 0.5 + 0.5 * sin(ang * 9.0 - t * 0.31 + 1.7);
    float a3 = 0.5 + 0.5 * sin(ang * 17.0 + t * 0.19 + 4.1);
    float rays = pow(a1 * a2, 1.6) + pow(a2 * a3, 2.0) * 0.6;
    vec3 rc = mix(cB, uGold, 0.35);
    col += rc * rays * exp(-r * 1.7) * 0.17 * uRays;
    col += rc * exp(-r * r * 3.0) * 0.08 * uRays;
  }

  // Suspense: everything outside a closing circle goes dark.
  float spotRadius = mix(1.9, 0.5, uSpot);
  float spot = smoothstep(spotRadius, spotRadius * 0.3, r);
  col *= mix(1.0, 0.1 + 0.9 * spot, uSpot);
  col += cB * spot * 0.05 * uSpot;

  // A shell going off lights the sky around it.
  vec2 fp = (uFlashPos - 0.5) * vec2(uAspect, 1.0);
  col += uFlashColor * uFlash * (0.005 + 0.09 * exp(-length(p - fp) * 1.6));

  col *= 1.0 + uBeat * 0.4;
  col += cA * uBeat * 0.05 * max(0.0, 1.0 - r);
  col *= 1.0 - 0.6 * uDim;
  col *= 1.0 - 0.6 * smoothstep(0.35, 1.2, length(p * vec2(0.85, 1.15)));

  gl_FragColor = vec4(max(col, 0.0), 1.0);
  #include <colorspace_fragment>
  // Dark gradients band badly on a projector; a little noise hides the steps.
  float grain = fract(sin(dot(gl_FragCoord.xy + fract(t) * 61.0, vec2(12.9898, 78.233))) * 43758.5453);
  gl_FragColor.rgb += (grain - 0.5) * uDither / 255.0;
}
`;

/* ---------------------------------- dust ---------------------------------- */

export const DUST_VERT = /* glsl */ `
uniform float uTime;
uniform float uScale;
attribute vec3 aSeed; // seed, size, rise speed
varying float vAlpha;
varying float vSeed;
void main() {
  vec3 p = position;
  float s = aSeed.x;
  p.y = mod(p.y + uTime * aSeed.z + 7.0, 14.0) - 7.0;
  p.x += sin(uTime * 0.11 + s * 31.0) * 0.35;
  vec4 mv = viewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = max(aSeed.y * uScale / -mv.z, 1.0);
  float twinkle = 0.55 + 0.45 * sin(uTime * (0.4 + s * 1.7) + s * 57.0);
  vAlpha = twinkle * smoothstep(7.0, 5.5, abs(p.y));
  vSeed = s;
}
`;

export const DUST_FRAG = /* glsl */ `
uniform vec3 uTintA;
uniform vec3 uTintB;
uniform float uGain;
varying float vAlpha;
varying float vSeed;
void main() {
  float d = length(gl_PointCoord - 0.5) * 2.0;
  float a = exp(-d * d * 4.0) * smoothstep(1.0, 0.7, d);
  gl_FragColor = vec4(mix(uTintA, uTintB, vSeed) * a * vAlpha * uGain, 1.0);
  #include <colorspace_fragment>
}
`;

/* --------------------------------- sparks --------------------------------- */

/**
 * One instance is one spark. Its whole flight is a closed form of its launch
 * state (gravity plus linear drag), so nothing is simulated on the CPU: the
 * vertex shader evaluates where the spark is now and where it was a moment
 * ago, and stretches a quad between the two for the trail.
 */
export const SPARK_VERT = /* glsl */ `
uniform float uTime;
uniform vec2 uRes;
attribute vec4 aA; // origin.xyz, birth
attribute vec4 aB; // velocity.xyz, life
attribute vec4 aC; // color.rgb, size
attribute vec4 aD; // drag, gravity, trail seconds, seed
attribute vec4 aE; // twinkle, birth boost, cooling, unused
varying vec2 vLocal;
varying vec2 vShape;
varying vec3 vColor;

vec3 flight(float t) {
  float k = max(aD.x, 0.001);
  vec3 terminal = vec3(0.0, -aD.y / k, 0.0);
  return aA.xyz + (aB.xyz - terminal) * ((1.0 - exp(-k * t)) / k) + terminal * t;
}

void main() {
  float age = uTime - aA.w;
  float life = aB.w;
  vLocal = vec2(0.0);
  vShape = vec2(0.0, 1.0);
  vColor = vec3(0.0);
  if (life <= 0.0 || age < 0.0 || age >= life) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float f = age / life;
  vec4 head = projectionMatrix * viewMatrix * vec4(flight(age), 1.0);
  vec4 tail = projectionMatrix * viewMatrix * vec4(flight(max(age - aD.z, 0.0)), 1.0);
  vec2 headPx = head.xy / head.w * 0.5 * uRes;
  vec2 tailPx = tail.xy / tail.w * 0.5 * uRes;
  vec2 dir = headPx - tailPx;
  float len = length(dir);
  dir = len > 0.001 ? dir / len : vec2(1.0, 0.0);

  float pxPerUnit = 0.5 * uRes.y * projectionMatrix[1][1] / head.w;
  float core = max(aC.w * pxPerUnit * mix(1.0, 0.55, smoothstep(0.5, 1.0, f)), 0.9);
  float rad = core * 2.6;
  float along = mix(-rad, len + rad, position.x);
  float across = position.y * rad;
  vec2 px = tailPx + dir * along + vec2(-dir.y, dir.x) * across;
  gl_Position = vec4(px / (0.5 * uRes) * head.w, head.z, head.w);
  vLocal = vec2(along, across);
  vShape = vec2(len, core);

  float fade = 1.0 - smoothstep(0.62, 1.0, f);
  float flick = step(0.45, fract(sin(aD.w * 91.7 + floor(uTime * 30.0) * 12.9898) * 43758.5453));
  float twinkle = mix(1.0, 0.12 + 0.88 * flick, aE.x * smoothstep(0.3, 0.55, f));
  // A star burns white at ignition and reddens as it burns out.
  vec3 col = mix(aC.rgb, aC.rgb * vec3(1.0, 0.42, 0.16), aE.z * smoothstep(0.45, 1.0, f));
  float hot = clamp(aE.y * exp(-age * 7.0), 0.0, 1.0);
  col = mix(col, vec3(dot(col, vec3(0.3333)) + 0.5), hot * 0.7);
  vColor = col * fade * twinkle * (1.0 + aE.y * exp(-age * 9.0));
}
`;

export const SPARK_FRAG = /* glsl */ `
varying vec2 vLocal;
varying vec2 vShape;
varying vec3 vColor;
void main() {
  float len = vShape.x;
  float core = vShape.y;
  float a = clamp(vLocal.x, 0.0, len);
  float d = length(vec2(vLocal.x - a, vLocal.y)) / core;
  float t = len > 0.5 ? a / len : 1.0;
  float body = exp(-d * d * 1.4) * t * t;
  float hd = length(vec2(vLocal.x - len, vLocal.y)) / core;
  float headCore = exp(-hd * hd * 1.2);
  float halo = 0.1 / (1.0 + hd * hd * 1.5);
  float intensity = (body * 0.6 + headCore + halo) * smoothstep(2.6, 1.8, d);
  gl_FragColor = vec4(vColor * intensity, 1.0);
  #include <colorspace_fragment>
}
`;

/* -------------------------------- confetti -------------------------------- */

/**
 * Paper, not sparks: heavy drag so a piece shot from a cannon stalls and then
 * flutters down at its terminal speed, swaying as it tumbles. Lit from above
 * so each piece flashes as it turns over.
 */
export const CONFETTI_VERT = /* glsl */ `
uniform float uTime;
attribute vec4 cA; // origin.xyz, birth
attribute vec4 cB; // velocity.xyz, life
attribute vec4 cC; // color.rgb, size
attribute vec4 cD; // tilt, flip phase, flip rate, sway rate
attribute vec4 cE; // drag, sway amount, aspect, seed
varying vec3 vColor;
varying float vLight;
varying float vGlint;

mat2 rot(float a) {
  float s = sin(a);
  float c = cos(a);
  return mat2(c, -s, s, c);
}

void main() {
  float age = uTime - cA.w;
  float life = cB.w;
  vColor = vec3(0.0);
  vLight = 0.0;
  vGlint = 0.0;
  if (life <= 0.0 || age < 0.0 || age >= life) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float k = max(cE.x, 0.001);
  vec3 terminal = vec3(0.0, -6.0 / k, 0.0);
  vec3 center = cA.xyz + (cB.xyz - terminal) * ((1.0 - exp(-k * age)) / k) + terminal * age;
  float seed = cE.w;
  float settle = 1.0 - exp(-age * 1.4);
  center.x += sin(age * cD.w + seed * 40.0) * cE.y * settle;
  center.z += cos(age * cD.w * 0.83 + seed * 17.0) * cE.y * 0.6 * settle;

  vec3 q = vec3(position.x * cC.w * cE.z, position.y * cC.w, 0.0);
  vec3 n = vec3(0.0, 0.0, 1.0);
  float flip = cD.y + age * cD.z;
  q.yz = rot(flip) * q.yz;
  n.yz = rot(flip) * n.yz;
  float tilt = cD.x + age * (0.6 + seed) * 0.9;
  q.xy = rot(tilt) * q.xy;
  n.xy = rot(tilt) * n.xy;
  float yaw = seed * 6.2832 + age * 0.7;
  q.xz = rot(yaw) * q.xz;
  n.xz = rot(yaw) * n.xz;

  float f = age / life;
  float scale = smoothstep(0.0, 0.03, f) * (1.0 - smoothstep(0.86, 1.0, f));
  gl_Position = projectionMatrix * viewMatrix * vec4(center + q * scale, 1.0);

  vec3 light = normalize(vec3(0.35, 0.8, 0.5));
  vec3 halfway = normalize(light + vec3(0.0, 0.0, 1.0));
  vLight = (0.3 + 0.7 * abs(dot(n, light))) * (n.z < 0.0 ? 0.78 : 1.0);
  vGlint = pow(abs(dot(n, halfway)), 60.0) * 1.6;
  vColor = cC.rgb;
}
`;

export const CONFETTI_FRAG = /* glsl */ `
varying vec3 vColor;
varying float vLight;
varying float vGlint;
void main() {
  gl_FragColor = vec4(vColor * vLight + vec3(vGlint), 1.0);
  #include <colorspace_fragment>
}
`;
