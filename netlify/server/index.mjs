// Netlify Server entry for Ensure. The node (agent/src/node.ts) writes its state and run reports
// next to its code, and on Netlify only /tmp is writable, so the app is copied there at start
// and run unchanged with `ensure serve`. It listens on $PORT, which is where Netlify sends requests.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..", "..");
const APP = "/tmp/ensure";
const MODULES = join(SRC, "agent", "node_modules");

if (!existsSync(join(APP, "agent", "state.json"))) {
  mkdirSync(join(APP, "web", "src"), { recursive: true });
  cpSync(join(SRC, "agent"), join(APP, "agent"), { recursive: true, filter: (p) => !p.startsWith(MODULES) });
  symlinkSync(MODULES, join(APP, "agent", "node_modules"));
  cpSync(join(SRC, "web", "dist"), join(APP, "web", "dist"), { recursive: true });
  cpSync(join(SRC, "web", "src", "abi.json"), join(APP, "web", "src", "abi.json"));
}

function node() {
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "serve"], {
    cwd: join(APP, "agent"),
    stdio: "inherit",
    env: process.env,
  });
  child.on("exit", (code, sig) => {
    console.log(`ensure node exited (${code ?? sig}); restarting in 3s`);
    setTimeout(node, 3000);
  });
}
node();
