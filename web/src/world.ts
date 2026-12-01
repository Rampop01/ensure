// The 3D world: an endless lattice (the maths behind ML-DSA), a deck of glass
// cards floating in it, merchants on an arc, and every payment, settlement,
// attack and freeze rendered as light. One colour: ember.
import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { CSS2DRenderer, CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";
import { drawFace } from "./face";
import type { Card, Merchant, Tab } from "./types";

const EMBER = new THREE.Color("#FF5A1F");
const ICE = new THREE.Color("#E9EEF2");
const VOID = new THREE.Color("#0B0908");
const CW = 3.4;
const CH = CW / 1.586;
const CD = 0.07;

type Anim = (dt: number) => boolean; // return false when finished

// ------------------------------------------------------------------ shaders

const NOISE = /* glsl */ `
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p){ vec2 i=floor(p), f=fract(p); vec2 u=f*f*(3.-2.*f);
  return mix(mix(hash(i),hash(i+vec2(1,0)),u.x), mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),u.x), u.y); }
float fbm(vec2 p){ float v=0., a=.5; for(int i=0;i<5;i++){ v+=a*noise(p); p*=2.03; a*=.5; } return v; }
`;

const latticeVert = /* glsl */ `
uniform float uTime, uIntro, uPixelRatio;
uniform vec3 uPulseO[6];
uniform float uPulseT[6];
attribute vec3 aStart;
attribute float aSeed;
varying float vGlow, vFog;
void main(){
  float k = smoothstep(0., 1., clamp(uIntro * 1.6 - aSeed * 0.6, 0., 1.));
  vec3 p = mix(aStart, position, k);
  p.y += 0.05 * sin(uTime * 0.5 + aSeed * 6.2831);
  float g = 0.;
  for (int i = 0; i < 6; i++) {
    float t = uTime - uPulseT[i];
    if (t > 0. && t < 3.5) {
      float d = distance(p, uPulseO[i]);
      g += exp(-pow((d - t * 7.) * 0.9, 2.)) * (1. - t / 3.5);
    }
  }
  vGlow = g;
  vec4 mv = modelViewMatrix * vec4(p, 1.);
  float dist = -mv.z;
  vFog = smoothstep(5., 30., dist);
  gl_PointSize = (2.6 + g * 7.) * (13. / dist) * uPixelRatio;
  gl_Position = projectionMatrix * mv;
}`;

const latticeFrag = /* glsl */ `
uniform vec3 uColor, uIce;
uniform float uFrost;
varying float vGlow, vFog;
void main(){
  float d = length(gl_PointCoord - .5);
  if (d > .5) discard;
  float a = smoothstep(.5, 0., d);
  vec3 col = mix(uColor, uIce, uFrost);
  float base = mix(.42, .2, uFrost);
  gl_FragColor = vec4(col * (base + vGlow * 4.), a * (1. - vFog) * (.6 + vGlow));
}`;

const frostFrag = /* glsl */ `
uniform float uFrost, uTime;
varying vec2 vUv;
${NOISE}
vec2 cell(vec2 p){ vec2 i=floor(p), f=fract(p); float d1=8., d2=8.;
  for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){ vec2 g=vec2(x,y); vec2 o=vec2(hash(i+g), hash(i+g+19.3));
    float d=length(g+o-f); if(d<d1){ d2=d1; d1=d; } else if(d<d2){ d2=d; } }
  return vec2(d1, d2); }
void main(){
  vec2 uv = vUv;
  vec2 q = abs(uv - .5) * 2.;
  float edge = max(q.x, q.y);
  vec2 w = uv + .04 * vec2(fbm(uv * 7.), fbm(uv * 7. + 3.1));
  float n = fbm(w * vec2(4., 2.6) + 5.);
  float grow = uFrost * 2.1 - (1. - edge) * 1.25 - n * .7;
  float f = smoothstep(0., .5, grow);
  vec2 c = cell(w * vec2(16., 10.));
  float facets = smoothstep(.0, .09, c.y - c.x);       // crystal boundaries
  float veins = 1. - smoothstep(.0, .035, c.y - c.x);  // bright edges between crystals
  vec2 c2 = cell(w * vec2(48., 30.));
  float fine = 1. - smoothstep(.0, .05, c2.y - c2.x);
  float star = step(.994, hash(floor(uv * vec2(260., 165.)))) * (.5 + .5 * sin(uTime * 3. + hash(floor(uv * 70.)) * 40.));
  float alpha = f * (.16 + (1. - facets) * .1 + veins * .38 + fine * .14 + star * .8);
  alpha += smoothstep(.82, 1., edge) * f * .25;
  gl_FragColor = vec4(vec3(.92, .95, .98), clamp(alpha, 0., .72));
}`;

const sheenFrag = /* glsl */ `
uniform vec2 uTilt;
uniform float uTime, uFrost;
varying vec2 vUv;
void main(){
  float band = vUv.x * .9 + vUv.y * .5 + uTilt.x * 1.1 - uTilt.y * .7;
  float s = exp(-pow((fract(band * .45 + uTime * .025) - .5) * 8., 2.));
  gl_FragColor = vec4(vec3(1., .62, .45) * s * .16 * (1. - uFrost * .7), 1.);
}`;

const shieldFrag = /* glsl */ `
uniform float uAlpha, uTime;
uniform vec3 uHit, uColor;
varying vec3 vPos;
varying vec3 vN;
void main(){
  vec3 p = normalize(vPos);
  vec2 uv = vec2(atan(p.z, p.x) * 6., asin(p.y) * 6.);
  vec2 h = vec2(1., 1.732);
  vec2 a = mod(uv, h) - h * .5, b = mod(uv - h * .5, h) - h * .5;
  vec2 g = dot(a, a) < dot(b, b) ? a : b;
  float hex = smoothstep(.42, .5, max(abs(g.x) * .866 + abs(g.y) * .5, abs(g.y)));
  float d = distance(p, normalize(uHit));
  float ripple = exp(-pow((d - uTime * 2.2) * 6., 2.));
  float fres = pow(1. - abs(dot(normalize(vN), vec3(0., 0., 1.))), 2.);
  float a2 = (hex * (.12 + ripple * 1.3) + fres * .28 + exp(-d * 6.) * .7) * uAlpha;
  gl_FragColor = vec4(uColor * (1.6 + ripple * 3.5), a2);
}`;

const passVert = /* glsl */ `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }`;
const shieldVert = /* glsl */ `varying vec3 vPos; varying vec3 vN; void main(){ vPos = position; vN = normalMatrix * normal; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }`;

// ------------------------------------------------------------------ helpers

function glowTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const g = c.getContext("2d")!;
  const r = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  r.addColorStop(0, "rgba(255,255,255,1)");
  r.addColorStop(0.25, "rgba(255,255,255,0.45)");
  r.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = r;
  g.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}

// One rounded-rectangle definition for every layer of the card, so all edges agree.
const R = 0.17; // corner radius of the card
const BEVEL = 0.016; // soft bevel around the glass
const FW = CW - 2 * BEVEL, FH = CH - 2 * BEVEL, FR = R - BEVEL; // the flat front face

function roundedShape(w: number, h: number, r: number) {
  const s = new THREE.Shape();
  const x = -w / 2, y = -h / 2;
  s.moveTo(x + r, y);
  s.lineTo(x + w - r, y);
  s.absarc(x + w - r, y + r, r, -Math.PI / 2, 0, false);
  s.lineTo(x + w, y + h - r);
  s.absarc(x + w - r, y + h - r, r, 0, Math.PI / 2, false);
  s.lineTo(x + r, y + h);
  s.absarc(x + r, y + h - r, r, Math.PI / 2, Math.PI, false);
  s.lineTo(x, y + r);
  s.absarc(x + r, y + r, r, Math.PI, Math.PI * 1.5, false);
  return s;
}

/** A rounded plane whose UVs run 0..1 across its bounds (for textures and shaders). */
function roundedPlane(w: number, h: number, r: number) {
  const g = new THREE.ShapeGeometry(roundedShape(w, h, r), 48);
  const pos = g.attributes.position, uv = g.attributes.uv;
  for (let i = 0; i < pos.count; i++) uv.setXY(i, (pos.getX(i) + w / 2) / w, (pos.getY(i) + h / 2) / h);
  return g;
}

/** The glass slab: a rounded rectangle extruded with a smooth bevel on every edge. */
function cardBody() {
  const g = new THREE.ExtrudeGeometry(roundedShape(FW, FH, FR), {
    depth: CD - 2 * BEVEL, bevelEnabled: true, bevelThickness: BEVEL, bevelSize: BEVEL, bevelSegments: 6, curveSegments: 48,
  });
  g.translate(0, 0, -(CD - 2 * BEVEL) / 2);
  g.computeVertexNormals();
  return g;
}

/** A thin frame that traces the front face's edge exactly. */
function edgeFrame(t: number) {
  const s = roundedShape(FW, FH, FR);
  s.holes.push(roundedShape(FW - 2 * t, FH - 2 * t, FR - t));
  return new THREE.ShapeGeometry(s, 48);
}

const damp = (a: number, b: number, k: number, dt: number) => THREE.MathUtils.damp(a, b, k, dt);

// ------------------------------------------------------------------ card object

class CardObj {
  group = new THREE.Group();
  body: THREE.Mesh;
  faceMat: THREE.MeshBasicMaterial;
  faceTex: THREE.CanvasTexture;
  canvas = document.createElement("canvas");
  frostMat: THREE.ShaderMaterial;
  sheenMat: THREE.ShaderMaterial;
  rim: THREE.Mesh;
  halo: THREE.Sprite;
  frost = 0;
  frostTarget = 0;
  target = { pos: new THREE.Vector3(), rot: new THREE.Euler(), scale: 1, dim: 1 };
  dim = 1;
  lastFaceFrost = -1;

  constructor(public card: Card, glow: THREE.Texture) {
    this.body = new THREE.Mesh(
      cardBody(),
      new THREE.MeshPhysicalMaterial({
        color: new THREE.Color("#1a100c"),
        metalness: 0.05,
        roughness: 0.14,
        transmission: 0.9,
        thickness: 0.8,
        ior: 1.47,
        clearcoat: 0.35,
        clearcoatRoughness: 0.35,
        attenuationColor: EMBER.clone(),
        attenuationDistance: 1.6,
        specularIntensity: 0.35,
        envMapIntensity: 0.6,
      }),
    );
    this.body.userData.cardId = card.id;
    this.group.add(this.body);

    this.faceTex = new THREE.CanvasTexture(this.canvas);
    this.faceTex.colorSpace = THREE.SRGBColorSpace;
    this.faceTex.anisotropy = 8;
    this.faceMat = new THREE.MeshBasicMaterial({ map: this.faceTex, transparent: true, toneMapped: false, depthWrite: false });
    const face = new THREE.Mesh(roundedPlane(FW, FH, FR), this.faceMat);
    face.position.z = CD / 2 + 0.003;
    this.group.add(face);

    this.sheenMat = new THREE.ShaderMaterial({
      vertexShader: passVert,
      fragmentShader: sheenFrag,
      uniforms: { uTilt: { value: new THREE.Vector2() }, uTime: { value: 0 }, uFrost: { value: 0 } },
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const sheen = new THREE.Mesh(roundedPlane(FW, FH, FR), this.sheenMat);
    sheen.position.z = CD / 2 + 0.005;
    this.group.add(sheen);

    this.frostMat = new THREE.ShaderMaterial({
      vertexShader: passVert,
      fragmentShader: frostFrag,
      uniforms: { uFrost: { value: 0 }, uTime: { value: 0 } },
      transparent: true,
      depthWrite: false,
    });
    const frost = new THREE.Mesh(roundedPlane(FW, FH, FR), this.frostMat);
    frost.position.z = CD / 2 + 0.007;
    this.group.add(frost);

    this.rim = new THREE.Mesh(edgeFrame(0.009), new THREE.MeshBasicMaterial({ color: EMBER.clone().multiplyScalar(2.6), transparent: true, toneMapped: false, depthWrite: false }));
    this.rim.position.z = CD / 2 + 0.009;
    this.group.add(this.rim);

    this.halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow, color: EMBER, transparent: true, opacity: 0.32, blending: THREE.AdditiveBlending, depthWrite: false }));
    this.halo.scale.set(CW * 2.4, CH * 2.6, 1);
    this.halo.position.z = -0.6;
    this.group.add(this.halo);

    this.redraw();
  }

  redraw() {
    drawFace(this.canvas, this.card, { frozen: this.frost, index: this.card.id });
    this.faceTex.needsUpdate = true;
    this.lastFaceFrost = this.frost > 0.5 ? 1 : 0;
  }

  update(dt: number, t: number, tilt: THREE.Vector2) {
    this.frost = damp(this.frost, this.frostTarget, 1.4, dt);
    if ((this.frost > 0.5 ? 1 : 0) !== this.lastFaceFrost) this.redraw();
    this.frostMat.uniforms.uFrost.value = this.frost;
    this.frostMat.uniforms.uTime.value = t;
    this.sheenMat.uniforms.uTime.value = t;
    this.sheenMat.uniforms.uTilt.value.copy(tilt);
    this.sheenMat.uniforms.uFrost.value = this.frost;

    const col = EMBER.clone().lerp(ICE, this.frost);
    const mat = this.body.material as THREE.MeshPhysicalMaterial;
    mat.attenuationColor.copy(col);
    mat.roughness = 0.14 + this.frost * 0.32;
    (this.rim.material as THREE.MeshBasicMaterial).color.copy(col).multiplyScalar(2.6 - this.frost * 1.8);
    (this.halo.material as THREE.SpriteMaterial).color.copy(col);

    this.dim = damp(this.dim, this.target.dim, 4, dt);
    (this.halo.material as THREE.SpriteMaterial).opacity = (0.32 - this.frost * 0.22) * this.dim;
    (this.rim.material as THREE.MeshBasicMaterial).opacity = 0.3 + 0.7 * this.dim;
    this.faceMat.opacity = 0.35 + 0.65 * this.dim;

    const g = this.group;
    g.position.x = damp(g.position.x, this.target.pos.x, 5, dt);
    g.position.y = damp(g.position.y, this.target.pos.y, 5, dt);
    g.position.z = damp(g.position.z, this.target.pos.z, 5, dt);
    g.rotation.x = damp(g.rotation.x, this.target.rot.x, 6, dt);
    g.rotation.y = damp(g.rotation.y, this.target.rot.y, 6, dt);
    g.rotation.z = damp(g.rotation.z, this.target.rot.z, 6, dt);
    const s = damp(g.scale.x, this.target.scale, 5, dt);
    g.scale.setScalar(s);
  }
}

// ------------------------------------------------------------------ merchant object

class MerchantObj {
  group = new THREE.Group();
  core: THREE.Mesh;
  shell: THREE.LineSegments;
  meter: THREE.Mesh;
  track: THREE.Mesh;
  label: CSS2DObject;
  el: HTMLDivElement;
  bump = 0;
  fill = -1;
  presence = 0;
  presenceTarget = 1;

  constructor(public m: Merchant) {
    this.core = new THREE.Mesh(new THREE.SphereGeometry(0.075, 24, 16), new THREE.MeshBasicMaterial({ color: EMBER.clone().multiplyScalar(4.5), toneMapped: false, transparent: true }));
    this.shell = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.IcosahedronGeometry(0.26, 0)),
      new THREE.LineBasicMaterial({ color: EMBER, transparent: true, opacity: 0.6, toneMapped: false }),
    );
    this.track = new THREE.Mesh(new THREE.RingGeometry(0.4, 0.415, 96), new THREE.MeshBasicMaterial({ color: EMBER, transparent: true, opacity: 0.18, toneMapped: false, side: THREE.DoubleSide }));
    this.meter = new THREE.Mesh(new THREE.RingGeometry(0.39, 0.425, 96, 1, Math.PI / 2, 0.0001), new THREE.MeshBasicMaterial({ color: EMBER.clone().multiplyScalar(4), transparent: true, toneMapped: false, side: THREE.DoubleSide }));
    this.group.add(this.core, this.shell, this.track, this.meter);

    this.el = document.createElement("div");
    this.el.className = "m-label";
    this.label = new CSS2DObject(this.el);
    this.label.position.set(0, -0.62, 0);
    this.group.add(this.label);
  }

  setTab(tab: Tab | undefined, allowed: boolean) {
    const fill = tab?.open && tab.deposit ? Math.min(1, tab.owed / tab.deposit) : 0;
    if (Math.abs(fill - this.fill) > 0.001) {
      this.fill = fill;
      this.meter.geometry.dispose();
      this.meter.geometry = new THREE.RingGeometry(0.39, 0.425, 96, 1, Math.PI / 2, -Math.max(0.0001, fill * Math.PI * 2));
    }
    this.presenceTarget = allowed ? 1 : 0.18;
    const amt = (n: number) => (n / 1e6).toFixed(3);
    this.el.innerHTML = `<b>${this.m.name}</b><span>${this.m.what}</span>${
      !allowed ? `<i>not on this card</i>` : tab?.open ? `<em>${amt(tab.owed)} <small>/ ${amt(tab.deposit)}</small></em>` : `<i>no tab</i>`
    }`;
    this.el.classList.toggle("off", !allowed);
  }

  update(dt: number, t: number) {
    this.presence = damp(this.presence, this.presenceTarget, 3, dt);
    this.bump = damp(this.bump, 0, 6, dt);
    const s = 1 + this.bump * 0.6;
    this.core.scale.setScalar(s * (0.8 + 0.2 * Math.sin(t * 2 + this.group.position.x)));
    this.shell.rotation.x += dt * 0.3;
    this.shell.rotation.y += dt * 0.45;
    this.shell.scale.setScalar(1 + this.bump * 0.25);
    (this.shell.material as THREE.LineBasicMaterial).opacity = 0.6 * this.presence;
    (this.core.material as THREE.MeshBasicMaterial).opacity = this.presence;
    (this.track.material as THREE.MeshBasicMaterial).opacity = 0.18 * this.presence;
    (this.meter.material as THREE.MeshBasicMaterial).opacity = this.presence;
    this.el.style.opacity = String(0.25 + 0.75 * this.presence);
  }
}

// ------------------------------------------------------------------ world

export class World {
  private renderer: THREE.WebGLRenderer;
  private labels: CSS2DRenderer;
  private composer: EffectComposer;
  private bloom: UnrealBloomPass;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private clock = new THREE.Timer();
  private elapsed = 0;
  private glow = glowTexture();
  private lattice: THREE.Points;
  private latticeMat: THREE.ShaderMaterial;
  private pulseIdx = 0;
  private cards = new Map<number, CardObj>();
  private merchants = new Map<string, MerchantObj>();
  private links = new Map<string, THREE.Line>();
  private linkOn = new Map<string, boolean>();
  private linkFrom = new THREE.Vector3(999, 0, 0);
  private anims: Anim[] = [];
  private shield: THREE.Mesh;
  private shieldMat: THREE.ShaderMaterial;
  private pointer = new THREE.Vector2();
  private tilt = new THREE.Vector2();
  private shake = 0;
  private intro = 0;
  private activeId = 0;
  // where the landing page wants the card; the app uses the default
  private stage = { x: 2.6, y: 0, z: 0, ry: -0.18 };
  private frostPreview: boolean | null = null;
  private raycaster = new THREE.Raycaster();
  onSelect?: (id: number) => void;

  constructor(private host: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    host.appendChild(this.renderer.domElement);

    this.labels = new CSS2DRenderer();
    this.labels.domElement.className = "labels";
    host.appendChild(this.labels.domElement);

    this.scene.background = VOID.clone();
    this.scene.fog = new THREE.FogExp2(VOID, 0.035);
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.35;

    this.camera = new THREE.PerspectiveCamera(32, 1, 0.1, 120);
    this.camera.position.set(0, 0.2, 10.5);

    const key = new THREE.PointLight(EMBER, 9, 18, 2);
    key.position.set(-3, 3, 4);
    this.scene.add(key, new THREE.AmbientLight(0xffffff, 0.08));

    // lattice
    const N = 26, S = 1.15;
    const pos: number[] = [], start: number[] = [], seed: number[] = [];
    for (let i = 0; i < N; i++)
      for (let j = 0; j < N; j++)
        for (let k = 0; k < N; k++) {
          const x = (i - N / 2) * S, y = (j - N / 2) * S, z = (k - N + 3) * S;
          pos.push(x, y, z);
          const r = 30 + Math.random() * 30, a = Math.random() * Math.PI * 2, b = Math.acos(2 * Math.random() - 1);
          start.push(r * Math.sin(b) * Math.cos(a), r * Math.sin(b) * Math.sin(a), r * Math.cos(b) - 10);
          seed.push(Math.random());
        }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute("aStart", new THREE.Float32BufferAttribute(start, 3));
    geo.setAttribute("aSeed", new THREE.Float32BufferAttribute(seed, 1));
    this.latticeMat = new THREE.ShaderMaterial({
      vertexShader: latticeVert,
      fragmentShader: latticeFrag,
      uniforms: {
        uTime: { value: 0 }, uIntro: { value: 0 }, uPixelRatio: { value: this.renderer.getPixelRatio() },
        uPulseO: { value: Array.from({ length: 6 }, () => new THREE.Vector3()) },
        uPulseT: { value: Array(6).fill(-100) },
        uColor: { value: EMBER.clone() }, uIce: { value: ICE.clone() }, uFrost: { value: 0 },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.lattice = new THREE.Points(geo, this.latticeMat);
    this.lattice.frustumCulled = false;
    this.scene.add(this.lattice);

    // shield
    this.shieldMat = new THREE.ShaderMaterial({
      vertexShader: shieldVert,
      fragmentShader: shieldFrag,
      uniforms: { uAlpha: { value: 0 }, uTime: { value: 0 }, uHit: { value: new THREE.Vector3(1, -1, 1) }, uColor: { value: EMBER.clone() } },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.shield = new THREE.Mesh(new THREE.SphereGeometry(2.35, 64, 48), this.shieldMat);
    this.shield.scale.set(1.15, 0.85, 0.55);
    this.shield.visible = false;
    this.scene.add(this.shield);

    // post
    // multisampled target: the composer otherwise renders without anti-aliasing (jagged edges)
    this.composer = new EffectComposer(this.renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 }));
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.75, 0.55, 0.92);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());

    addEventListener("resize", () => this.resize());
    addEventListener("pointermove", (e) => {
      this.pointer.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    });
    this.renderer.domElement.addEventListener("click", (e) => this.click(e));
    this.resize();
    this.renderer.setAnimationLoop(() => this.frame());
  }

  // ------------------------------------------------------------ public API

  openApp() {
    this.stage = { x: 0, y: 0, z: 0, ry: 0 };
    this.frostPreview = null;
  }

  /** Landing page staging: move the card stack as the reader scrolls. */
  setStage(s: Partial<{ x: number; y: number; z: number; ry: number }>) {
    Object.assign(this.stage, s);
  }

  /** Frost the card for show (landing page), without touching its data. null = follow the card. */
  previewFrost(on: boolean | null) {
    this.frostPreview = on;
  }

  /** A ripple through the lattice from the card. */
  pulse() {
    const c = this.cards.get(this.activeId);
    if (c) this.latticePulse(c.group.position);
  }

  /** Merchant addresses currently on stage. */
  merchantIds() {
    return [...this.merchants.keys()];
  }

  setCards(list: Card[], active: number) {
    this.activeId = active;
    for (const c of list) {
      let o = this.cards.get(c.id);
      if (!o) {
        o = new CardObj(c, this.glow);
        o.group.position.set(0, -6, -4);
        o.group.scale.setScalar(0.4);
        this.scene.add(o.group);
        this.cards.set(c.id, o);
      }
      const changed = o.card.spent !== c.spent || o.card.locked !== c.locked || o.card.name !== c.name || o.card.frozen !== c.frozen;
      o.card = { ...c };
      o.frostTarget = c.frozen ? 1 : 0;
      if (changed) o.redraw();
    }
    const others = list.filter((c) => c.id !== active);
    const a = this.cards.get(active);
    if (a) {
      a.target.pos.set(0, -0.55, 0);
      a.target.scale = 1;
      a.target.dim = 1;
    }
    others.forEach((c, i) => {
      const o = this.cards.get(c.id)!;
      o.target.pos.set(0.42 * (i + 1), -0.55 + 0.26 * (i + 1), -0.55 * (i + 1));
      o.target.rot.set(0, 0, 0.035 * (i + 1));
      o.target.scale = 1 - 0.05 * (i + 1);
      o.target.dim = 0.35 / (i + 1);
    });
  }

  setMerchants(list: Merchant[], allowed: (m: string) => boolean, tab: (m: string) => Tab | undefined) {
    const n = list.length;
    list.forEach((m, i) => {
      let o = this.merchants.get(m.addr);
      if (!o) {
        o = new MerchantObj(m);
        this.scene.add(o.group);
        this.merchants.set(m.addr, o);
      }
      const u = n === 1 ? 0 : (i / (n - 1)) * 2 - 1; // -1 .. 1
      o.group.position.set(u * 2.55, 2.28 - Math.abs(u) * 0.3, -1.6 + Math.abs(u) * 0.3);
      o.setTab(tab(m.addr), allowed(m.addr));
      this.link(m.addr, allowed(m.addr));
    });
  }

  /** One request paid: a voucher travels card -> merchant. */
  voucher(merchant: string) {
    const m = this.merchants.get(merchant);
    if (!m) return;
    this.packet(this.curve(merchant), 0.55, 0.16, () => { m.bump = 1; });
  }

  /** A merchant settled a tab on chain. */
  settle(merchant: string) {
    const m = this.merchants.get(merchant);
    if (!m) return;
    this.packet(this.curve(merchant), 0.9, 0.34, () => {
      m.bump = 2;
      this.shockwave(m.group.position, 1.6);
      this.latticePulse(m.group.position);
    });
  }

  tabOpened(merchant: string) {
    const m = this.merchants.get(merchant);
    if (m) { m.bump = 1.4; this.shockwave(m.group.position, 0.9); }
  }

  /** Something tried to spend and the card refused: it hits the shield and shatters. */
  refused(from: "outside" | string) {
    const card = this.cards.get(this.activeId);
    if (!card) return;
    const origin = from === "outside" || !this.merchants.has(from)
      ? new THREE.Vector3(6.5, -3.6, 2.5)
      : this.merchants.get(from)!.group.position.clone();
    const center = card.group.position.clone();
    const dir = center.clone().sub(origin).normalize();
    const hit = center.clone().sub(dir.clone().multiply(new THREE.Vector3(2.35 * 1.15, 2.35 * 0.85, 2.35 * 0.55)).multiplyScalar(0.92));

    const shard = new THREE.Mesh(
      new THREE.TetrahedronGeometry(0.16),
      new THREE.MeshBasicMaterial({ color: new THREE.Color("#F4EFEA").multiplyScalar(3), toneMapped: false }),
    );
    const trail = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.glow, color: new THREE.Color("#F4EFEA"), blending: THREE.AdditiveBlending, transparent: true, opacity: 0.8, depthWrite: false }));
    trail.scale.setScalar(0.9);
    shard.position.copy(origin);
    this.scene.add(shard, trail);
    let t = 0;
    this.anims.push((dt) => {
      t += dt / 0.75;
      const k = Math.min(1, t);
      shard.position.lerpVectors(origin, hit, k * k);
      trail.position.copy(shard.position);
      shard.rotation.x += dt * 9;
      shard.rotation.y += dt * 7;
      if (k >= 1) {
        this.scene.remove(shard, trail);
        this.impact(hit, center);
        return false;
      }
      return true;
    });
  }

  freezeFlash(frozen: boolean) {
    const c = this.cards.get(this.activeId);
    if (c) this.latticePulse(c.group.position);
    if (frozen) this.shake = 0.25;
  }

  // ------------------------------------------------------------ effects

  private curve(merchant: string) {
    const c = this.cards.get(this.activeId)!.group.position;
    const m = this.merchants.get(merchant)!.group.position;
    const a = new THREE.Vector3(c.x + THREE.MathUtils.clamp(m.x * 0.35, -CW * 0.4, CW * 0.4), c.y + CH * 0.5, c.z);
    const mid = a.clone().lerp(m, 0.5).add(new THREE.Vector3(0, 0.25, 1.1));
    return new THREE.QuadraticBezierCurve3(a, mid, m.clone());
  }

  private link(merchant: string, on: boolean) {
    this.linkOn.set(merchant, on);
    const old = this.links.get(merchant);
    if (old) { this.scene.remove(old); old.geometry.dispose(); }
    if (!on || !this.cards.get(this.activeId)) return;
    const line = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(this.curve(merchant).getPoints(64)),
      new THREE.LineDashedMaterial({ color: EMBER, dashSize: 0.06, gapSize: 0.09, transparent: true, opacity: 0.35, toneMapped: false }),
    );
    line.computeLineDistances();
    this.links.set(merchant, line);
    this.scene.add(line);
  }

  private packet(curve: THREE.Curve<THREE.Vector3>, dur: number, size: number, done: () => void) {
    const sprites = Array.from({ length: 7 }, (_, i) => {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.glow, color: EMBER.clone().multiplyScalar(i ? 3.5 : 9), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }));
      s.scale.setScalar(size * (i ? 1.6 - i * 0.18 : 2.2));
      (s.material as THREE.SpriteMaterial).opacity = i ? 0.55 - i * 0.07 : 1;
      this.scene.add(s);
      return s;
    });
    let t = 0;
    this.anims.push((dt) => {
      t += dt / dur;
      sprites.forEach((s, i) => s.position.copy(curve.getPoint(THREE.MathUtils.clamp(t - i * 0.035, 0, 1))));
      if (t >= 1.25) {
        sprites.forEach((s) => this.scene.remove(s));
        return false;
      }
      if (t >= 1 && !(curve as any)._done) { (curve as any)._done = true; done(); }
      return true;
    });
  }

  private shockwave(at: THREE.Vector3, size: number) {
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.42, 0.46, 96),
      new THREE.MeshBasicMaterial({ color: EMBER.clone().multiplyScalar(3.2), transparent: true, toneMapped: false, side: THREE.DoubleSide, depthWrite: false }),
    );
    ring.position.copy(at);
    this.scene.add(ring);
    let t = 0;
    this.anims.push((dt) => {
      t += dt / 1.1;
      ring.scale.setScalar(1 + (1 - (1 - t) ** 3) * size * 2.2);
      (ring.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 1 - t);
      if (t >= 1) { this.scene.remove(ring); ring.geometry.dispose(); return false; }
      return true;
    });
  }

  private latticePulse(at: THREE.Vector3) {
    const u = this.latticeMat.uniforms;
    const i = this.pulseIdx++ % 6;
    u.uPulseO.value[i].copy(at);
    u.uPulseT.value[i] = u.uTime.value;
  }

  private impact(hit: THREE.Vector3, center: THREE.Vector3) {
    this.shake = 0.35;
    this.shield.visible = true;
    this.shield.position.copy(center);
    const local = hit.clone().sub(center).divide(this.shield.scale);
    this.shieldMat.uniforms.uHit.value.copy(local);
    let t = 0;
    this.anims.push((dt) => {
      t += dt;
      this.shieldMat.uniforms.uTime.value = t;
      this.shieldMat.uniforms.uAlpha.value = t < 0.08 ? t / 0.08 : Math.max(0, 1 - (t - 0.08) / 1.4);
      if (t > 1.5) { this.shield.visible = false; return false; }
      return true;
    });
    // shatter
    const N = 160;
    const pos = new Float32Array(N * 3), vel: THREE.Vector3[] = [];
    const normal = hit.clone().sub(center).normalize();
    for (let i = 0; i < N; i++) {
      pos.set([hit.x, hit.y, hit.z], i * 3);
      const v = new THREE.Vector3().randomDirection().multiplyScalar(1 + Math.random() * 3.5);
      if (v.dot(normal) < 0) v.reflect(normal);
      vel.push(v);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    const pts = new THREE.Points(g, new THREE.PointsMaterial({ map: this.glow, color: new THREE.Color("#FFE1D3").multiplyScalar(3), size: 0.09, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }));
    this.scene.add(pts);
    let s = 0;
    this.anims.push((dt) => {
      s += dt;
      for (let i = 0; i < N; i++) {
        vel[i].multiplyScalar(1 - dt * 2.2);
        pos[i * 3] += vel[i].x * dt;
        pos[i * 3 + 1] += vel[i].y * dt - dt * s * 0.6;
        pos[i * 3 + 2] += vel[i].z * dt;
      }
      g.attributes.position.needsUpdate = true;
      (pts.material as THREE.PointsMaterial).opacity = Math.max(0, 1 - s / 1.3);
      if (s > 1.3) { this.scene.remove(pts); g.dispose(); return false; }
      return true;
    });
    this.latticePulse(hit);
  }

  // ------------------------------------------------------------ loop

  private click(e: MouseEvent) {
    const p = new THREE.Vector2((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    this.raycaster.setFromCamera(p, this.camera);
    const hits = this.raycaster.intersectObjects([...this.cards.values()].map((c) => c.body));
    const id = hits[0]?.object.userData.cardId;
    if (id !== undefined && id !== this.activeId) this.onSelect?.(id);
  }

  private resize() {
    const w = innerWidth, h = innerHeight;
    this.camera.aspect = w / h;
    // keep the card comfortably sized on narrow screens
    this.camera.position.z = w / h < 1 ? 15 : 10.5;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.labels.setSize(w, h);
    this.composer.setSize(w, h);
    this.bloom.resolution.set(w, h);
  }

  private frame() {
    this.clock.update();
    const dt = Math.min(0.05, this.clock.getDelta());
    const t = (this.elapsed += dt);
    this.intro = Math.min(1, this.intro + dt / 3.2);
    const u = this.latticeMat.uniforms;
    u.uTime.value = t;
    u.uIntro.value = this.intro;

    const active = this.cards.get(this.activeId);
    u.uFrost.value = damp(u.uFrost.value, active?.frostTarget ?? 0, 1.2, dt);

    this.tilt.x = damp(this.tilt.x, this.pointer.x, 3, dt);
    this.tilt.y = damp(this.tilt.y, this.pointer.y, 3, dt);
    if (active) {
      active.target.rot.set(-this.tilt.y * 0.22 + Math.sin(t * 0.6) * 0.03, this.tilt.x * 0.32 + Math.sin(t * 0.4) * 0.05, 0);
      const st = this.stage;
      active.target.rot.y += st.ry;
      active.target.pos.set(st.x, -0.55 + st.y + Math.sin(t * 0.9) * 0.05, st.z);
      active.frostTarget = this.frostPreview === null ? (active.card.frozen ? 1 : 0) : this.frostPreview ? 1 : 0;
      let i = 0;
      for (const c of this.cards.values()) {
        if (c === active) continue;
        i++;
        c.target.pos.set(st.x + 0.42 * i, -0.55 + st.y + 0.26 * i, st.z - 0.55 * i);
      }
    }
    if (active) {
      for (const c of this.cards.values()) {
        if (c === active) continue;
        c.target.rot.x = active.target.rot.x;
        c.target.rot.y = active.target.rot.y;
      }
    }
    for (const c of this.cards.values()) c.update(dt, t, this.tilt);
    for (const m of this.merchants.values()) m.update(dt, t);
    // anims may start new anims (impact -> shield, packet -> shockwave): keep those too
    const running = this.anims;
    this.anims = [];
    this.anims = running.filter((a) => a(dt)).concat(this.anims);

    // keep the dashed links attached while the card glides between landing sections
    if (active && active.group.position.distanceTo(this.linkFrom) > 0.04) {
      this.linkFrom.copy(active.group.position);
      for (const [m, on] of this.linkOn) this.link(m, on);
    }

    this.shake = damp(this.shake, 0, 5, dt);
    this.camera.position.x = this.tilt.x * 0.5 + (Math.random() - 0.5) * this.shake * 0.3;
    this.camera.position.y = 0.2 + this.tilt.y * 0.3 + (Math.random() - 0.5) * this.shake * 0.3;
    this.camera.lookAt(0, 0, 0);
    this.lattice.rotation.y = Math.sin(t * 0.05) * 0.08;

    this.composer.render();
    this.labels.render(this.scene, this.camera);
  }
}
