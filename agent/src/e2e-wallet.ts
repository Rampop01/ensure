// End-to-end test of the "own your card" flow on a deployed Ensure site, with a
// stand-in for QoreX: an EIP-1193 provider injected into a real browser that signs
// with the owner's testnet key (a PQ-registered account with an open EVM window).
//
//   npx tsx src/e2e-wallet.ts https://ensure-iaua.onrender.com /path/to/playwright-core
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import type { Hex } from "viem";
import { owner, walletFor, EVM_FEES, pub } from "./lib.js";

const [site, pwDir] = process.argv.slice(2);
const { chromium } = await import(pathToFileURL(join(pwDir, "index.mjs")).href);
const o = await owner();
const wallet = walletFor(o);

const b = await chromium.launch({ channel: "chrome", headless: true, args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"] });
const p = await b.newPage({ viewport: { width: 1600, height: 900 } });
p.on("pageerror", (e: Error) => console.log(`PAGEERROR: ${e.message}`));

// The "wallet": every request from the page is answered here, in Node, like QoreX would.
await p.exposeFunction("__wallet", async (method: string, params: any[]) => {
  switch (method) {
    case "eth_requestAccounts":
    case "eth_accounts":
      return [o.evm];
    case "eth_chainId":
      return "0x2648";
    case "wallet_switchEthereumChain":
      return null;
    case "eth_sendTransaction": {
      const t = params[0];
      console.log(`  wallet approves: ${t.data?.slice(0, 10)} → ${t.to}${t.value && t.value !== "0x0" ? ` value ${BigInt(t.value)}` : ""}`);
      return wallet.sendTransaction({ to: t.to as Hex, data: t.data as Hex, value: t.value ? BigInt(t.value) : 0n, gas: t.gas ? BigInt(t.gas) : 1_200_000n, ...EVM_FEES });
    }
    default:
      return pub.request({ method: method as any, params: params as any });
  }
});
// Injected as plain text so the TypeScript loader cannot rewrite it.
await p.addInitScript(`window.ethereum = {
  isQoreX: true,
  request: ({ method, params }) => window.__wallet(method, params || []),
  on() {}, removeListener() {},
};`);

await p.goto(site, { waitUntil: "networkidle", timeout: 120_000 });
await p.waitForTimeout(3000);
await p.click(".hero .launch");
await p.waitForTimeout(2500);
await p.click("#acct button");
await p.waitForTimeout(6000);
console.log("connected:", await p.$eval("#acct", (e: Element) => e.textContent));
console.log("caption:", await p.$eval("#caption", (e: Element) => e.textContent));

// Issue a personal card: small limits, two merchants.
await p.click("#issue");
await p.waitForTimeout(800);
await p.fill('input[name="name"]', "My own agent");
await p.fill('input[name="limit"]', "0.5");
await p.fill('input[name="cap"]', "0.2");
await p.click('dialog button[value="ok"]');
for (let i = 0; i < 60; i++) {
  await p.waitForTimeout(2000);
  const c = await p.$eval("#caption", (e: Element) => e.textContent);
  if (/New card issued|reverted|post-quantum key|refused|rejected/i.test(c ?? "")) { console.log("caption:", c); break; }
}
console.log("card panel:", await p.$eval("#cardPanel", (e: Element) => (e.textContent ?? "").replace(/\s+/g, " ").slice(0, 160)));

// The agent spends with it, inside its limits.
await p.click("#run");
for (let i = 0; i < 50; i++) {
  await p.waitForTimeout(2000);
  const c = await p.$eval("#caption", (e: Element) => e.textContent);
  if (/Done\.|stopped|busy/.test(c ?? "")) { console.log("caption:", c); break; }
}
console.log("ledger:", (await p.$$eval("#ledger li", (l: Element[]) => l.map((x) => `${x.querySelector(".t")?.textContent} ${x.querySelector(".a")?.textContent}`))).slice(0, 6).join(" | "));

// Freeze it with the wallet, as its owner.
await p.click("#freeze");
for (let i = 0; i < 30; i++) {
  await p.waitForTimeout(2000);
  const t = await p.$eval("#cardPanel .sub", (e: Element) => e.textContent);
  if (/Frozen/.test(t ?? "")) { console.log("owner froze it:", t); break; }
}
await p.screenshot({ path: process.env.SHOT ?? "e2e-wallet.png" });
await b.close();
