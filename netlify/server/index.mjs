// Netlify Server entry for Ensure. The node (agent/src/node.ts) writes its state and run reports
// next to its code, and on Netlify only /tmp is writable, so the app is copied there at start
// and run unchanged with `ensure serve` on an internal port. This file exports a handler at once
// (Netlify needs one within 10 s) and passes each request through, waiting while the node starts.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..", "..");
const APP = process.env.ENSURE_APP_DIR ?? "/tmp/ensure";
const MODULES = join(SRC, "agent", "node_modules");
const INNER = 8787;
const NODE = `http://127.0.0.1:${INNER}`;

if (!existsSync(join(APP, "agent", "state.json"))) {
  mkdirSync(join(APP, "web", "src"), { recursive: true });
  cpSync(join(SRC, "agent"), join(APP, "agent"), { recursive: true, filter: (p) => !p.startsWith(MODULES) });
  symlinkSync(MODULES, join(APP, "agent", "node_modules"));
  cpSync(join(SRC, "web", "dist"), join(APP, "web", "dist"), { recursive: true });
  cpSync(join(SRC, "web", "src", "abi.json"), join(APP, "web", "src", "abi.json"));
}

function start() {
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "serve"], {
    cwd: join(APP, "agent"),
    stdio: "inherit",
    env: { ...process.env, PORT: String(INNER) },
  });
  child.on("exit", (code, sig) => {
    console.log(`ensure node exited (${code ?? sig}); restarting in 3s`);
    setTimeout(start, 3000);
  });
}
start();

/** Wait (up to ~15 s, inside Netlify's 20 s budget) for the node to answer. */
async function ready() {
  for (let i = 0; i < 60; i++) {
    try {
      await fetch(`${NODE}/info`, { signal: AbortSignal.timeout(1000) });
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  return false;
}

export default async (req) => {
  if (!(await ready())) return new Response("Ensure is starting, try again in a few seconds", { status: 503 });
  const url = new URL(req.url);
  const headers = new Headers(req.headers);
  headers.delete("host");
  const res = await fetch(NODE + url.pathname + url.search, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
    redirect: "manual",
  });
  // stream the body through (the live event stream stays open)
  const out = new Headers(res.headers);
  out.delete("content-encoding");
  out.delete("content-length");
  return new Response(res.body, { status: res.status, headers: out });
};
