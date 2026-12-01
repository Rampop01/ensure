// The printed face of a card, drawn on a canvas and mapped onto the 3D glass.
import { fmt, type Card } from "./types";

export const EMBER = "#FF5A1F"; // the one brand colour
export const EMBER_SOFT = "#FF8A5C";
export const BONE = "#F4EFEA";
export const ICE = "#E9EEF2"; // frost is not a colour, it is the absence of ember

export const FACE_W = 2048;
export const FACE_H = Math.round(2048 / 1.586);

function numberFor(agent: string) {
  const h = agent.slice(2, 18).toUpperCase();
  return `${h.slice(0, 4)}  ${h.slice(4, 8)}  ${h.slice(8, 12)}  ${h.slice(12, 16)}`;
}

/** A lattice "chip": the post-quantum hardness assumption, as a glyph. */
function chip(g: CanvasRenderingContext2D, x: number, y: number, s: number, ink: string) {
  g.save();
  g.translate(x, y);
  g.strokeStyle = ink;
  g.lineWidth = 3;
  g.globalAlpha = 0.9;
  const r = 26;
  g.beginPath();
  g.roundRect(0, 0, s * 1.3, s, r);
  g.stroke();
  const n = 5;
  const pts: [number, number][] = [];
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      const px = (s * 1.3 * (i + 0.5)) / n + (j % 2 ? 9 : -9);
      const py = (s * (j + 0.5)) / n;
      pts.push([px, py]);
    }
  g.globalAlpha = 0.35;
  g.lineWidth = 2;
  for (let k = 0; k < pts.length; k++) {
    const [a, b] = pts[k];
    if ((k + 1) % n) { g.beginPath(); g.moveTo(a, b); g.lineTo(...pts[k + 1]); g.stroke(); }
    if (k + n < pts.length) { g.beginPath(); g.moveTo(a, b); g.lineTo(...pts[k + n]); g.stroke(); }
  }
  g.globalAlpha = 1;
  g.fillStyle = ink;
  for (const [a, b] of pts) { g.beginPath(); g.arc(a, b, 6, 0, Math.PI * 2); g.fill(); }
  g.restore();
}

export function drawFace(canvas: HTMLCanvasElement, card: Card, opts: { frozen: number; index: number }) {
  canvas.width = FACE_W;
  canvas.height = FACE_H;
  const g = canvas.getContext("2d")!;
  const frost = opts.frozen > 0.5;
  const ink = frost ? ICE : EMBER;
  const text = frost ? "rgba(233,238,242,0.92)" : BONE;
  const dim = frost ? "rgba(233,238,242,0.45)" : "rgba(244,239,234,0.5)";
  g.clearRect(0, 0, FACE_W, FACE_H);
  const P = 120;

  // wordmark
  g.fillStyle = ink;
  g.font = `italic 400 170px "Instrument Serif"`;
  g.textBaseline = "alphabetic";
  g.fillText("ensure", P, P + 120);

  // network mark
  g.font = `500 44px "Geist Mono"`;
  g.textAlign = "right";
  g.fillStyle = dim;
  g.fillText("ML-DSA-87 · FIPS 204", FACE_W - P, P + 40);
  g.fillStyle = text;
  g.fillText(frost ? "FROZEN" : `CARD ${String(card.id).padStart(2, "0")}`, FACE_W - P, P + 110);
  g.textAlign = "left";

  chip(g, P, 470, 170, ink);

  // number
  g.fillStyle = text;
  g.font = `400 112px "Geist Mono"`;
  g.fillText(numberFor(card.agent), P, 860);

  // holder + limit
  g.font = `500 44px "Geist Mono"`;
  g.fillStyle = dim;
  g.fillText("ISSUED TO", P, 1000);
  g.fillText("LIMIT", 1150, 1000);
  g.fillText("VALID THRU", 1560, 1000);
  g.font = `500 64px "Geist"`;
  g.fillStyle = text;
  g.fillText(card.name.toUpperCase().slice(0, 22), P, 1080);
  g.fillText(`${fmt(card.limit, 2)} QOR`, 1150, 1080);
  const d = new Date(card.expiry * 1000);
  g.fillText(`${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getFullYear()).slice(2)}`, 1560, 1080);

  // spend rail: spent | locked | free, in tints of the one colour
  const y = FACE_H - 70, w = FACE_W - 2 * P;
  const sp = Math.min(1, card.spent / card.limit), lk = Math.min(1 - sp, card.locked / card.limit);
  g.fillStyle = frost ? "rgba(233,238,242,0.18)" : "rgba(255,90,31,0.18)";
  g.fillRect(P, y, w, 10);
  g.fillStyle = frost ? ICE : EMBER;
  g.fillRect(P, y, w * sp, 10);
  g.fillStyle = frost ? "rgba(233,238,242,0.6)" : EMBER_SOFT;
  g.globalAlpha = 0.55;
  g.fillRect(P + w * sp, y, w * lk, 10);
  g.globalAlpha = 1;
}
