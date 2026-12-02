import "./style.css";
import { World } from "./world";
import { Simulation } from "./sim";
import { Live, findNode } from "./live";
import { QOR, fmt, short, type AttackKind, type Card, type FeedEvent, type Source } from "./types";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const EXPLORER = "https://explore.qore.network/tx/";

const ATTACKS: { kind: AttackKind; title: string; text: string }[] = [
  { kind: "injection", title: "Prompt injection", text: "A web page tells the agent to pay an attacker. The agent obeys; the card does not." },
  { kind: "forged", title: "Forged voucher", text: "A merchant tries to cash a voucher the agent never signed." },
  { kind: "replay", title: "Replay", text: "A merchant submits the same voucher twice to be paid twice." },
  { kind: "overspend", title: "Overspend", text: "The agent tries to lock three times its per-merchant cap." },
  { kind: "stranger", title: "Stolen card number", text: "Someone who is not the agent tries to spend with the card." },
];
const REASONS: Record<string, string> = {
  MerchantNotAllowed: "merchant not on this card",
  BadVoucherSignature: "ML-DSA-87 signature invalid",
  StaleVoucher: "voucher already settled",
  OverTabCap: "over the per-merchant cap",
  OverCardLimit: "over the card limit",
  NotCardAgent: "caller is not the card's agent",
  CardIsFrozen: "card is frozen",
  CardExpired: "card expired",
  VoucherOverDeposit: "voucher exceeds the tab",
  TabAlreadyOpen: "a tab is already open",
  InsufficientFunds: "owner funds too low",
};

// ------------------------------------------------------------------ boot

async function pickSource(): Promise<Source> {
  if (new URLSearchParams(location.search).has("sim")) return new Simulation();
  // Live whenever an Ensure node answers: the configured one, or the server that served this page.
  const node = import.meta.env.VITE_NODE_URL ?? "";
  const info = await findNode(node);
  if (info) {
    try {
      const live = new Live(node, info);
      await live.start();
      return live;
    } catch (e) {
      console.warn("live source unavailable, falling back to simulation", e);
    }
  }
  return new Simulation();
}

await Promise.all(
  ['italic 400 40px "Instrument Serif"', '400 40px "Geist Mono"', '500 40px "Geist Mono"', '500 40px "Geist"'].map((f) => document.fonts.load(f)),
);

const src = await pickSource();
const world = new World($("world"));
let active = src instanceof Live && src.demoCard != null ? src.demoCard : 0; // visitors start on the public demo card
let busy = false;

// ------------------------------------------------------------------ chrome

$("mode").innerHTML =
  src.mode === "live"
    ? `<i></i><b>Live</b> · QoreChain diana testnet`
    : `<i></i><b>Simulation</b> · real ML-DSA-87 signatures · chain simulated`;

function renderAcct() {
  const el = $("acct");
  const mine = src instanceof Live && src.account;
  el.innerHTML = `<span>${src instanceof Live ? (mine ? "Your funds" : "Demo funds") : "Owner funds"} <strong>${fmt(src.funds())} QOR</strong></span>`;
  if (src instanceof Live) {
    const b = document.createElement("button");
    b.textContent = mine ? short(src.account!) : "Connect QoreX";
    b.title = mine ? "Connected with QoreX: you see and control your own cards" : "Own a card: connect your QoreX wallet (testnet)";
    b.onclick = async () => {
      if (src.account) return;
      try {
        await src.connect();
        active = src.cards()[0]?.id ?? -1;
        sync();
        say(src.cards().length ? "These are your cards. Only your QoreX key can change them." : "Connected. Issue your first card: Ensure's agent will hold it, inside your limits.");
      } catch (e: any) { say(e?.shortMessage ?? e?.message ?? String(e)); }
    };
    if (mine && src.funds() > 0) {
      const w = document.createElement("button");
      w.className = "ghost";
      w.textContent = "Withdraw";
      w.title = "Move your unlocked funds from EnsureCards back to your QoreX wallet";
      w.onclick = async () => {
        const all = src.funds() / 1e6;
        const raw = prompt(`Withdraw how much QOR back to your wallet? (available: ${all})`, String(all));
        if (raw == null) return;
        const amt = Number(raw);
        if (!(amt > 0) || amt > all + 1e-9) { say(`Enter an amount between 0 and ${all} QOR.`); return; }
        w.disabled = true;
        say(`Approve in QoreX: withdraw ${amt} QOR to your wallet.`);
        try {
          const tx = await (src as Live).withdraw(Math.round(amt * 1e6));
          say(`Withdrawn: ${amt} QOR is back in your wallet. Money locked in open tabs stays until the merchant settles.`);
          row("issue", `Withdrew ${amt} QOR`, "", `back to your wallet · <a href="https://explore.qore.network/tx/${tx}" target="_blank" rel="noopener">${tx.slice(0, 10)}…</a>`);
        } catch (e: any) { say(e?.shortMessage ?? e?.message ?? String(e)); }
        sync();
      };
      el.appendChild(w);
    }
    el.appendChild(b);
  }
}

const card = (): Card | undefined => src.cards().find((c) => c.id === active) ?? src.cards()[0];

function renderCard() {
  const c = card();
  const p = $("cardPanel");
  if (!c) { p.innerHTML = `<div class="eyebrow">No cards yet</div><p class="cname">Issue one to begin.</p>`; return; }
  const free = Math.max(0, c.limit - c.spent - c.locked);
  const days = Math.max(0, (c.expiry - Date.now() / 1000) / 86400);
  const allowed = src.merchants().filter((m) => src.allowed(c.id, m.addr)).length;
  const [whole, frac] = fmt(free).split(".");
  p.innerHTML = `
    <div class="eyebrow"><span class="dot"></span>Card ${String(c.id).padStart(2, "0")}</div>
    <div class="cname">${c.name}</div>
    <div class="big ${c.frozen ? "frozen" : ""}">${whole}<small>.${frac}</small></div>
    <div class="sub ${c.frozen ? "frozen" : ""}">${c.frozen ? "Frozen · nothing can spend" : "QOR the agent can still spend"}</div>
    <div class="rail">
      <span class="spent" style="left:0;width:${(c.spent / c.limit) * 100}%"></span>
      <span class="locked" style="left:${(c.spent / c.limit) * 100}%;width:${(c.locked / c.limit) * 100}%"></span>
    </div>
    <div class="legend"><span>spent ${fmt(c.spent, 2)}</span><span>in tabs ${fmt(c.locked, 2)}</span><span>limit ${fmt(c.limit, c.limit % QOR ? 2 : 0)}</span></div>
    <ul class="facts">
      <li><span>Per-merchant cap</span><b>${fmt(c.perTabCap, 2)} QOR</b></li>
      <li><span>Merchants allowed</span><b>${allowed} of ${src.merchants().length}</b></li>
      <li><span>Expires in</span><b>${days >= 1 ? `${Math.floor(days)} days` : `${Math.round(days * 24)} hours`}</b></li>
      <li><span>Agent</span><b>${short(c.agent)}</b></li>
      <li><span>Signature</span><b class="pq">ML-DSA-87</b></li>
    </ul>`;
  const f = $("freeze");
  f.classList.toggle("on", c.frozen);
  f.querySelector("span")!.textContent = c.frozen ? "Unfreeze" : "Freeze";
}

function renderSwitch() {
  const s = $("switch");
  s.innerHTML = "";
  for (const c of src.cards()) {
    const b = document.createElement("button");
    b.textContent = String(c.id).padStart(2, "0");
    b.title = c.name;
    b.className = `${c.id === active ? "on" : ""} ${c.frozen ? "frozen" : ""}`;
    b.onclick = () => select(c.id);
    s.appendChild(b);
  }
}

function sync() {
  const c = card();
  if (c) active = c.id;
  world.setCards(src.cards(), active);
  world.setMerchants(src.merchants(), (m) => src.allowed(active, m), (m) => src.tab(active, m));
  renderCard();
  renderSwitch();
  renderAcct();
}

function select(id: number) {
  active = id;
  sync();
  say(`${card()?.name}. Its own limits, its own merchants, its own key.`);
}
world.onSelect = select;

// ------------------------------------------------------------------ caption

let capTimer = 0;
function say(text: string) {
  const el = $("caption");
  el.classList.add("out");
  clearTimeout(capTimer);
  capTimer = window.setTimeout(() => {
    el.textContent = text;
    el.classList.remove("out");
    capTimer = window.setTimeout(() => el.classList.add("out"), 6500);
  }, 280);
}

// ------------------------------------------------------------------ ledger

const ledger = $("ledger");
const tabRows = new Map<string, { li: HTMLLIElement; n: number }>(); // one live row per open tab

const name = (addr: string) => src.merchants().find((m) => m.addr.toLowerCase() === addr.toLowerCase())?.name ?? short(addr);
const txLink = (tx?: string) =>
  !tx ? "" : src.mode === "live" ? `<a href="${EXPLORER}${tx}" target="_blank" rel="noreferrer">${short(tx)} ↗</a>` : `tx ${short(tx)} (simulated)`;

function row(cls: string, title: string, amount: string, detail: string) {
  const li = document.createElement("li");
  li.className = cls;
  li.innerHTML = `<span class="t">${title}</span><span class="a">${amount}</span><span class="d">${detail}</span>`;
  ledger.prepend(li);
  while (ledger.children.length > 40) ledger.lastElementChild!.remove();
  return li;
}

function onEvent(e: FeedEvent) {
  const onActive = "card" in e && e.card === active;
  switch (e.kind) {
    case "voucher": {
      if (onActive) world.voucher(e.merchant);
      const key = `${e.card}:${e.merchant}`;
      let v = tabRows.get(key);
      if (!v || !v.li.isConnected) {
        const li = row("voucher", "", "", "");
        v = { li, n: 0 };
        tabRows.set(key, v);
      }
      v.n++;
      v.li.querySelector(".t")!.innerHTML = `${name(e.merchant)} · ${e.what}<span class="n">×${v.n}</span>`;
      v.li.querySelector(".a")!.textContent = fmt(e.total);
      v.li.querySelector(".d")!.textContent = `ML-DSA-87 voucher · ${e.sigBytes} B · ${e.sig}… · ${e.ms.toFixed(1)} ms`;
      v.li.classList.remove("bump");
      void v.li.offsetWidth;
      v.li.classList.add("bump");
      break;
    }
    case "open":
      if (onActive) world.tabOpened(e.merchant);
      row("open", `Tab opened · ${name(e.merchant)}`, `${fmt(e.amount)}`, `locked on chain · ${txLink(e.tx)}`);
      break;
    case "settle":
      if (onActive) world.settle(e.merchant);
      tabRows.delete(`${e.card}:${e.merchant}`);
      row("settle", `Settled · ${name(e.merchant)}`, `${fmt(e.paid)}`, `pqcVerify ✓ on chain · ${txLink(e.tx)}`);
      break;
    case "refused": {
      if (onActive) world.refused(e.attack === "forged" || e.attack === "replay" ? e.target : "outside");
      const a = ATTACKS.find((x) => x.kind === e.attack);
      row("refused", `${a?.title ?? "Refused"} → ${name(e.target)}`, "refused",
        `${e.reason} · ${REASONS[e.reason] ?? "rule broken"}${e.tx ? " · " + txLink(e.tx) : ""}`);
      if (onActive) say(`Refused by the contract: ${REASONS[e.reason] ?? e.reason}. Nothing moved.`);
      break;
    }
    case "freeze":
      if (onActive) world.freezeFlash(true);
      row("freeze", `Card ${String(e.card).padStart(2, "0")} frozen`, "", "freezing only removes power · any merchant stops serving");
      break;
    case "unfreeze":
      if (onActive) world.freezeFlash(false);
      row("open", `Card ${String(e.card).padStart(2, "0")} unfrozen`, "", "needs the owner's post-quantum authorisation");
      break;
    case "issue":
      row("open", `Card ${String(e.card).padStart(2, "0")} issued`, "", "limits set with the owner's ML-DSA-87 key");
      active = e.card;
      break;
    case "say":
      if (e.text) say(e.text);
      break;
    case "allow":
      break;
  }
  sync();
}
src.on(onEvent);

// ------------------------------------------------------------------ actions

const runBtn = $("run");
async function act(fn: () => Promise<void>) {
  if (busy) return;
  busy = true;
  runBtn.classList.add("busy");
  try { await fn(); } catch (e: any) { say(e?.shortMessage ?? e?.message ?? String(e)); } finally {
    busy = false;
    runBtn.classList.remove("busy");
    sync();
  }
}

runBtn.onclick = () => act(() => src.runAgent(active));

const pop = $("attacks");
pop.innerHTML = ATTACKS.map((a) => `<button data-k="${a.kind}"><b>${a.title}</b><span>${a.text}</span></button>`).join("");
$("attackBtn").onclick = (e) => { e.stopPropagation(); pop.classList.toggle("open"); };
pop.onclick = (e) => {
  const k = (e.target as HTMLElement).closest("button")?.dataset.k as AttackKind | undefined;
  pop.classList.remove("open");
  if (k) void act(() => src.attack(active, k));
};
addEventListener("click", () => pop.classList.remove("open"));

$("freeze").onclick = () => {
  const c = card();
  if (!c) return;
  if (c.frozen) {
    say("Unfreezing needs the owner's post-quantum authorisation.");
    void act(() => src.unfreeze(c.id));
  } else {
    say("Frozen. The agent cannot open or top up a tab, and merchants stop serving at once.");
    void act(() => src.freeze(c.id));
  }
};

// issue dialog
const dlg = $("issueDlg") as HTMLDialogElement;
$("issue").onclick = async () => {
  const live = src instanceof Live;
  if (live && !src.account) {
    try { await src.connect(); sync(); } catch (e: any) { say(e?.shortMessage ?? e?.message ?? String(e)); return; }
  }
  dlg.innerHTML = `
    <form method="dialog">
      <h2>Issue a <em>card</em></h2>
      <p>Give an agent its own card instead of your wallet. These limits are enforced by the contract, not by the AI.</p>
      <label><span>Name</span><input type="text" name="name" value="Travel agent" maxlength="22" required /></label>
      <div class="row">
        <label><span>Limit · QOR</span><input type="number" name="limit" value="${live ? 1 : 3}" min="0.01" step="0.01" /></label>
        <label><span>Per merchant</span><input type="number" name="cap" value="${live ? 0.3 : 0.8}" min="0.01" step="0.01" /></label>
        <label><span>Days</span><input type="number" name="days" value="7" min="1" max="365" /></label>
      </div>
      <label><span>Usable at</span>
        <div class="chips">${src.merchants().map((m, i) => `<label><input type="checkbox" name="m" value="${m.addr}" ${i < 2 ? "checked" : ""}/><span>${m.name} · ${m.what}</span></label>`).join("")}</div>
      </label>
      ${live ? `<p class="note">Held by Ensure's agent ${short((src as Live).info.agent)}. You deposit the limit from your QoreX wallet; unused money stays yours. QoreX asks you to approve each step (deposit, issue, one per merchant), each inside your post-quantum EVM window.</p>` : ""}
      <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button value="ok">Issue card</button></div>
    </form>`;
  dlg.showModal();
  dlg.onclose = () => {
    if (dlg.returnValue !== "ok") return;
    const f = new FormData(dlg.querySelector("form")!);
    void act(async () => {
      const input = {
        name: String(f.get("name")),
        limit: Math.round(Number(f.get("limit")) * QOR),
        perTabCap: Math.round(Number(f.get("cap")) * QOR),
        days: Number(f.get("days")),
        merchants: f.getAll("m").map(String),
      };
      if (src instanceof Live) await src.issue(input, say);
      else await src.issue(input);
      say("New card issued. The agent can only ever spend inside these limits.");
    });
  };
};

// ------------------------------------------------------------------ landing page
// The page scrolls over the live 3D world; each section stages the card and plays a scene.

const landing = $("landing");
type Stage = { x: number; y: number; z: number; ry: number };
const STAGES: Record<string, Stage> = {
  hero: { x: 2.6, y: 0, z: 0, ry: -0.18 },
  problem: { x: 4.3, y: -0.1, z: -2.4, ry: -0.55 },
  how: { x: 2.7, y: -0.1, z: 0, ry: -0.22 },
  refuses: { x: 0, y: -0.2, z: -3.4, ry: 0 },
  pq: { x: 4.6, y: 0.1, z: -2.6, ry: -0.5 },
  who: { x: 4.6, y: -0.2, z: -2.6, ry: -0.55 },
  compare: { x: 0, y: -5.5, z: -3, ry: 0 },
  cta: { x: 0, y: 1.45, z: -0.9, ry: 0 },
};

let stageName = "hero";
let howTimer = 0;
let howPlayed = false; // the demo plays once, then stays still so people can read
const steps = [...landing.querySelectorAll<HTMLLIElement>(".steps li")];
const lightStep = (i: number) => steps.forEach((li, k) => li.classList.toggle("lit", k === i));

/** "How it works" plays itself: issue, then a burst of vouchers, then settlement, on repeat. */
function playHow() {
  clearTimeout(howTimer);
  if (stageName !== "how" || landing.classList.contains("gone") || howPlayed) { lightStep(-1); return; }
  howPlayed = true;
  const ms = world.merchantIds();
  lightStep(0);
  world.pulse();
  let k = 0;
  const tick = () => {
    if (stageName !== "how") { lightStep(-1); return; }
    if (k < 14) {
      lightStep(1);
      world.voucher(ms[k % ms.length]);
      k++;
      howTimer = window.setTimeout(tick, 260);
    } else if (k < 14 + ms.length) {
      lightStep(2);
      world.settle(ms[k - 14]);
      k++;
      howTimer = window.setTimeout(tick, 700);
    } else {
      howTimer = window.setTimeout(() => lightStep(-1), 1600);
    }
  };
  howTimer = window.setTimeout(tick, 1100);
}

function enterStage(name: string) {
  if (name === stageName) return;
  stageName = name;
  world.setStage(STAGES[name] ?? STAGES.hero);
  world.previewFrost(null);
  if (name === "how") playHow();
  if (name === "pq") world.pulse();
  landing.querySelectorAll(".lnav .links a").forEach((a) =>
    a.classList.toggle("on", a.getAttribute("href") === `#${landing.querySelector(`[data-stage="${name}"]`)?.id}`));
}

const stageObs = new IntersectionObserver(
  (entries) => entries.forEach((e) => e.isIntersecting && enterStage((e.target as HTMLElement).dataset.stage!)),
  { root: landing, rootMargin: "-45% 0px -45% 0px" },
);
landing.querySelectorAll<HTMLElement>("[data-stage]").forEach((el) => stageObs.observe(el));

// reveal on scroll
const revealObs = new IntersectionObserver(
  (entries) => entries.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("in"); revealObs.unobserve(e.target); } }),
  { root: landing, threshold: 0.15 },
);
landing.querySelectorAll<HTMLElement>("section:not(.hero) > *, .options article, .steps li, .grid article, .cols article, .spec li").forEach((el, i) => {
  el.classList.add("rv");
  el.style.transitionDelay = `${(i % 4) * 70}ms`;
  revealObs.observe(el);
});

// security tiles: hover throws that attack at the card
let lastHit = 0;
landing.querySelectorAll<HTMLElement>(".grid article").forEach((el, i) => {
  el.addEventListener("mouseenter", () => {
    if (el.hasAttribute("data-frost")) { world.previewFrost(true); return; }
    if (performance.now() - lastHit < 650) return;
    lastHit = performance.now();
    const ms = world.merchantIds();
    world.refused(i % 3 === 1 ? ms[i % ms.length] : "outside");
  });
  if (el.hasAttribute("data-frost")) el.addEventListener("mouseleave", () => world.previewFrost(null));
});

function openApp() {
  landing.classList.add("gone");
  document.body.classList.remove("intro");
  clearTimeout(howTimer);
  lightStep(-1);
  world.openApp();
  sync();
  setTimeout(() => say("This is an agent's card. It can spend, but only inside limits the chain enforces."), 700);
}
function openLanding() {
  landing.classList.remove("gone");
  document.body.classList.add("intro");
  const name = stageName;
  stageName = "";
  enterStage(name);
}
document.body.classList.add("intro");
world.setStage(STAGES.hero);
landing.querySelectorAll<HTMLElement>(".launch").forEach((b) => (b.onclick = openApp));
document.querySelector<HTMLElement>(".top .word")!.style.cursor = "pointer";
document.querySelector<HTMLElement>(".top .word")!.onclick = openLanding;

sync();
