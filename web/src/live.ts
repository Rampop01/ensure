// Live source: reads EnsureCards on the QoreChain diana testnet, acts through
// QoreX (window.ethereum, every EVM tx runs inside a post-quantum EVM window),
// and streams the agent's off-chain vouchers from the Ensure node
// (`npm run ensure serve` in agent/), which runs the agent and the merchants.
import {
  createPublicClient, createWalletClient, custom, defineChain, getAddress, http, maxUint256,
  type Address, type Hex,
} from "viem";
import abi from "./abi.json";
import type { AttackKind, Card, FeedEvent, Merchant, Source, Tab } from "./types";

const WEI_PER_U = 10n ** 12n;
const toU = (wei: bigint) => Number(wei / WEI_PER_U);
const toWei = (u: number) => BigInt(Math.round(u)) * WEI_PER_U;

export const diana = defineChain({
  id: 9800,
  name: "QoreChain Testnet (diana)",
  nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
  rpcUrls: { default: { http: ["https://evm-testnet.qore.host"] } },
  blockExplorers: { default: { name: "QoreChain Explorer", url: "https://explore.qore.network" } },
});

export interface LiveConfig {
  contract: Address;
  node: string; // Ensure node URL: merchants + agent + event stream
}

export class Live implements Source {
  readonly mode = "live" as const;
  private pub = createPublicClient({ chain: diana, transport: http() });
  private account?: Address;
  private list: Card[] = [];
  private shops: Merchant[] = [];
  private names: Record<number, string> = {};
  private tabs = new Map<string, Tab>();
  private allow = new Map<string, boolean>();
  private ownerFunds = 0;
  private listeners: ((e: FeedEvent) => void)[] = [];

  constructor(private cfg: LiveConfig) {}

  async start() {
    const info = await fetch(`${this.cfg.node}/info`).then((r) => r.json());
    this.shops = info.merchants;
    this.names = info.cardNames ?? {};
    const es = new EventSource(`${this.cfg.node}/events`);
    es.onmessage = (m) => {
      const e = JSON.parse(m.data) as FeedEvent;
      if (e.kind === "voucher") {
        const t = this.tabs.get(`${e.card}:${e.merchant}`);
        if (t) t.owed = Math.max(t.owed, e.total);
      }
      this.emit(e);
      if (e.kind !== "voucher" && e.kind !== "say") void this.refresh();
    };
    await this.refresh();
    setInterval(() => void this.refresh(), 4000);
  }

  // ------------------------------------------------------------ reads
  cards() { return this.list; }
  merchants() { return this.shops; }
  funds() { return this.ownerFunds; }
  tab(card: number, m: string) { return this.tabs.get(`${card}:${m}`); }
  allowed(card: number, m: string) { return this.allow.get(`${card}:${m}`) ?? false; }
  on(fn: (e: FeedEvent) => void) { this.listeners.push(fn); }
  private emit(e: FeedEvent) { for (const l of this.listeners) l(e); }

  private read<T>(functionName: string, args: unknown[] = []) {
    return this.pub.readContract({ address: this.cfg.contract, abi, functionName, args }) as Promise<T>;
  }

  async refresh() {
    const count = Number(await this.read<bigint>("cardCount"));
    const cards: Card[] = [];
    for (let id = 0; id < count; id++) {
      const [owner, agent, limit, perTabCap, expiry, , frozen, spent, locked] =
        await this.read<[Address, Address, bigint, bigint, bigint, number, boolean, bigint, bigint]>("cards", [BigInt(id)]);
      if (this.account && getAddress(owner) !== this.account) continue;
      cards.push({
        id, owner, agent, frozen,
        name: this.names[id] ?? `Agent card ${id}`,
        limit: toU(limit), perTabCap: toU(perTabCap), expiry: Number(expiry), spent: toU(spent), locked: toU(locked),
      });
      for (const s of this.shops) {
        const [deposit, settled, , epoch, open] =
          await this.read<[bigint, bigint, bigint, number, boolean]>("tabs", [BigInt(id), s.addr]);
        const key = `${id}:${s.addr}`;
        const prev = this.tabs.get(key);
        const sameTab = prev && prev.epoch === epoch && prev.open === open;
        this.tabs.set(key, {
          deposit: toU(deposit), settled: toU(settled), epoch, open,
          owed: sameTab ? Math.max(prev.owed, toU(settled)) : toU(settled),
        });
        this.allow.set(key, await this.read<boolean>("merchantAllowed", [BigInt(id), s.addr]));
      }
    }
    this.list = cards;
    const owner = this.account ?? cards[0]?.owner;
    if (owner) this.ownerFunds = toU(await this.read<bigint>("funds", [owner]));
    this.emit({ kind: "say", text: "" });
  }

  // ------------------------------------------------------------ QoreX
  async connect(): Promise<Address> {
    const eth = (window as any).ethereum;
    if (!eth) throw new Error("QoreX not found. Install the QoreX extension and switch it to testnet (diana).");
    const [a] = await eth.request({ method: "eth_requestAccounts" });
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x2648" }] });
    } catch { /* QoreX may already be on diana */ }
    this.account = getAddress(a);
    await this.refresh();
    return this.account;
  }

  private async write(functionName: string, args: unknown[], value?: bigint): Promise<Hex> {
    if (!this.account) await this.connect();
    const wallet = createWalletClient({ account: this.account!, chain: diana, transport: custom((window as any).ethereum) });
    const hash = await wallet.writeContract({ address: this.cfg.contract, abi, functionName, args, value, chain: diana, account: this.account! });
    await this.pub.waitForTransactionReceipt({ hash });
    return hash;
  }

  private node(path: string, body?: unknown) {
    return fetch(`${this.cfg.node}${path}`, { method: "POST", body: body ? JSON.stringify(body) : undefined }).then(async (r) => {
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.why ?? j.error ?? `node said ${r.status}`);
      return j;
    });
  }

  async issue(i: { name: string; limit: number; perTabCap: number; days: number; merchants: string[]; agent?: string }) {
    if (!this.account) {
      // No wallet connected: the Ensure node issues it with the owner's ML-DSA-87 key.
      const r = await this.node("/issue", i);
      this.names[r.id] = i.name;
      await this.refresh();
      return r.id as number;
    }
    if (!i.agent) throw new Error("A live card needs the agent's 0x address.");
    const before = Number(await this.read<bigint>("cardCount"));
    const expiry = BigInt(Math.floor(Date.now() / 1000) + i.days * 86400);
    await this.write("setCard", [this.account, maxUint256, i.agent, toWei(i.limit), toWei(i.perTabCap), expiry, 6 * 3600, "0x"]);
    const id = before; // setCard issues the next id
    for (const m of i.merchants) await this.write("setMerchant", [BigInt(id), m, true, "0x"]);
    await fetch(`${this.cfg.node}/name`, { method: "POST", body: JSON.stringify({ card: id, name: i.name }) }).catch(() => {});
    this.names[id] = i.name;
    await this.refresh();
    this.emit({ kind: "issue", card: id });
    return id;
  }

  async deposit(u: number) {
    await this.write("deposit", [], toWei(u));
    await this.refresh();
  }

  async freeze(card: number) {
    if (!this.account) { await this.node(`/freeze?card=${card}`); await this.refresh(); return; }
    await this.write("freeze", [BigInt(card)]);
    await this.refresh();
    this.emit({ kind: "freeze", card });
  }

  async unfreeze(card: number) {
    if (!this.account) { await this.node(`/unfreeze?card=${card}`); await this.refresh(); return; }
    await this.write("unfreeze", [BigInt(card), "0x"]);
    await this.refresh();
    this.emit({ kind: "unfreeze", card });
  }

  async runAgent(card: number) {
    await fetch(`${this.cfg.node}/run?card=${card}`, { method: "POST" });
  }

  async attack(card: number, kind: AttackKind) {
    await fetch(`${this.cfg.node}/attack?card=${card}&kind=${kind}`, { method: "POST" });
  }
}
