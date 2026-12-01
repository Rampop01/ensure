// Shared plumbing: endpoints, keys, broadcasting on the native lane, EVM clients.
// QoreChain diana TESTNET only. Never prints key material.
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { StargateClient } from "@cosmjs/stargate";
import { ed25519 } from "@noble/curves/ed25519";
import {
  EthNativeSigner,
  deriveUnifiedAccount,
  type UnifiedAccount,
} from "@qorechain/sdk";
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const CHAIN_ID = "qorechain-diana";
export const EVM_CHAIN_ID = 9800;
export const REST = process.env.QORE_REST ?? "https://api-testnet.qore.host";
export const RPC = process.env.QORE_RPC ?? "https://rpc-testnet.qore.host";
export const EVM_RPC = process.env.QORE_EVM_RPC ?? "https://evm-testnet.qore.host";
export const EXPLORER = "https://explore.qore.network/tx/";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const SECRETS = process.env.ENSURE_DIR ?? join(homedir(), ".config", "ensure");
export const OWNER_ENV = join(SECRETS, "owner.env");
export const AGENT_ENV = join(SECRETS, "agent.env");
export const GATEWAY_ENV = join(SECRETS, "gateway.env"); // the merchants' payment gateway (settles tabs)
export const STATE_FILE = join(ROOT, "state.json");

// ---------------------------------------------------------------- state & secrets

export interface State {
  vault?: Hex;
  cards?: Hex; // EnsureCards deployment
  cardNames?: Record<number, string>;
  owner?: { cosmos: string; evm: Hex }; // public addresses only
  agent?: Hex; // expected agent address (checks the host's keys)
  gateway?: Hex; // expected gateway address
  demoCard?: number; // public demo card, owned by the gateway
  merchants?: { name: string; what: string; price: number; addr: Hex }[];
  payees?: Record<string, string>; // name -> qor1 address
  attacker?: string;
  usedInstructions?: string[];
}
export const loadState = (): State => (existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {});
export const saveState = (s: State) => writeFileSync(STATE_FILE, JSON.stringify(s, null, 2) + "\n");

export function readEnv(file: string): Record<string, string> {
  // On a host (Render, Railway) keys come from environment variables instead of ~/.config/ensure.
  const fromEnv = Object.fromEntries(
    ["OWNER_MNEMONIC", "AGENT_MNEMONIC", "AGENT_ED25519_KEY", "GATEWAY_MNEMONIC"].filter((k) => process.env[k])
      // tolerate values pasted with quotes or stray spaces
      .map((k) => [k, process.env[k]!.trim().replace(/^["']|["']$/g, "").trim().replace(/\s+/g, " ")]),
  );
  if (!existsSync(file)) {
    if (Object.keys(fromEnv).length) return fromEnv;
    throw new Error(`missing ${file}: run "npm run ensure init" first`);
  }
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => /^[A-Z0-9_]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"(.*)"$/, "$1")]),
  );
}
export function writeSecret(file: string, lines: string[]) {
  mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  if (existsSync(file)) throw new Error(`${file} already exists; not overwriting`);
  writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
}

export const owner = (): Promise<UnifiedAccount> => deriveUnifiedAccount(readEnv(OWNER_ENV).OWNER_MNEMONIC, 0);
export const agent = (): Promise<UnifiedAccount> => deriveUnifiedAccount(readEnv(AGENT_ENV).AGENT_MNEMONIC, 0);
/** The merchant gateway: account 0 submits settlements; accounts 1..3 receive each merchant's money. */
export const gateway = (i = 0): Promise<UnifiedAccount> => deriveUnifiedAccount(readEnv(GATEWAY_ENV).GATEWAY_MNEMONIC, i);
/** The agent's linked ed25519 key: it may spend from the owner's account inside the on-chain rules. */
export function agentKey() {
  const sk = Uint8Array.from(Buffer.from(readEnv(AGENT_ENV).AGENT_ED25519_KEY, "hex"));
  const pk = ed25519.getPublicKey(sk);
  return {
    sk,
    pk,
    wallet: { publicKey: pk, async signMessage(m: Uint8Array) { return { signature: ed25519.sign(m, sk) }; } },
  };
}

// ---------------------------------------------------------------- amounts

export function toUqor(qor: string | number): string {
  const s = String(qor);
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error(`amount in QOR, e.g. 1 or 0.5 (got "${s}")`);
  const [i, f = ""] = s.split(".");
  return (BigInt(i) * 1000000n + BigInt((f + "000000").slice(0, 6))).toString();
}
export const fmt = (uqor: string | bigint | number) =>
  `${(Number(uqor) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 })} QOR`;
export const fmtWei = (wei: bigint) => fmt(wei / 1_000_000_000_000n);
export const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- native lane

export async function getJson(path: string): Promise<any> {
  const r = await fetch(`${REST}${path}`);
  return r.status === 200 ? r.json() : null;
}
export async function balance(addr: string): Promise<string> {
  const b = await getJson(`/cosmos/bank/v1beta1/balances/${addr}`);
  return b?.balances?.find((x: any) => x.denom === "uqor")?.amount ?? "0";
}

/** Sign with the account's keys (hybrid secp256k1 + ML-DSA-87 unless "classical") and broadcast. */
export async function broadcast(acc: UnifiedAccount, messages: any[], memo: string, mode: "hybrid" | "classical" = "hybrid") {
  const a = await getJson(`/cosmos/auth/v1beta1/accounts/${acc.cosmos}`);
  const base = a?.account?.base_account ?? a?.account ?? {};
  const signer = new EthNativeSigner(acc, { signMode: mode, rest: REST });
  const transport = await StargateClient.connect(RPC);
  const req = {
    chainId: CHAIN_ID,
    accountNumber: BigInt(base.account_number ?? 0),
    sequence: BigInt(base.sequence ?? 0),
    memo,
    messages,
  };
  try {
    let gasLimit = 800000;
    try {
      const sim = await (signer as any).simulate?.(transport, req);
      if (sim) gasLimit = Math.ceil(Number(sim) * 1.4);
    } catch { /* keep the generous default */ }
    const fee = { amount: [{ denom: "uqor", amount: String(Math.ceil(gasLimit * 0.15)) }], gas: String(gasLimit) };
    return await signer.signAndBroadcast(transport as any, { ...req, fee } as any);
  } finally {
    transport.disconnect();
  }
}

/** The chain's own record of a transaction: code, events and whether the ML-DSA-87 layer verified. */
export async function onChain(hash: string) {
  for (let i = 0; i < 20; i++) {
    const t = await getJson(`/cosmos/tx/v1beta1/txs/${hash}`);
    if (t) {
      const ev = t.tx_response.events
        .filter((e: any) => e.type === "pqc_hybrid_verify")
        .map((e: any) => Object.fromEntries(e.attributes.map((x: any) => [x.key, x.value])));
      return { code: t.tx_response.code as number, events: t.tx_response.events, hybrid: ev.some((e: any) => e.status === "verified") };
    }
    await sleep(3000);
  }
  return null;
}

// ---------------------------------------------------------------- EVM lane

export const diana = defineChain({
  id: EVM_CHAIN_ID,
  name: "QoreChain Testnet (diana)",
  nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
  rpcUrls: { default: { http: [EVM_RPC] } },
});
export const pub = createPublicClient({ chain: diana, transport: http() });
export const walletFor = (acc: UnifiedAccount) =>
  createWalletClient({ account: privateKeyToAccount(acc.privateKey as Hex), chain: diana, transport: http() });

/** Fixed fees keep the EVM window's value budget predictable (value + gas x fee cap). */
export const EVM_FEES = { maxFeePerGas: 150_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n } as const; // base fee is 100 gwei

export const vaultAbi = parseAbi([
  "function owner() view returns (address)",
  "function mandate() view returns (address agent, uint128 perPaymentCap, uint128 dailyCap, uint64 expiry)",
  "function frozen() view returns (bool)",
  "function nonce() view returns (uint256)",
  "function isPayee(address) view returns (bool)",
  "function spentToday() view returns (uint256)",
  "function paymentCount() view returns (uint256)",
  "function headroom() view returns (uint256)",
  "function mandateMessage(address agent, uint128 perPaymentCap, uint128 dailyCap, uint64 expiry, uint256 nonce) view returns (bytes)",
  "function payeeMessage(address payee, bool allowed, uint256 nonce) view returns (bytes)",
  "function unfreezeMessage(uint256 nonce) view returns (bytes)",
  "function withdrawMessage(address to, uint256 amount, uint256 nonce) view returns (bytes)",
  "function setMandate(address agent, uint128 perPaymentCap, uint128 dailyCap, uint64 expiry, bytes sig)",
  "function setPayee(address payee, bool allowed, bytes sig)",
  "function unfreeze(bytes sig)",
  "function ownerWithdraw(address to, uint256 amount, bytes sig)",
  "function freeze()",
  "function pay(address to, uint256 amount, bytes32 ref)",
  "event Paid(address indexed agent, address indexed to, uint256 amount, bytes32 indexed ref, uint256 spentToday)",
  "error OwnerKeyNotRegistered()",
  "error OwnerKeyNotProven()",
  "error BadPqcSignature()",
  "error NotAgent()",
  "error AgentKeyNotProven()",
  "error VaultFrozen()",
  "error MandateExpired()",
  "error PayeeNotAllowed(address to)",
  "error OverPaymentCap(uint256 amount, uint256 cap)",
  "error OverDailyCap(uint256 wouldSpend, uint256 cap)",
  "error NotOwnerOrAgent()",
  "error TransferFailed()",
]);

export function vaultAddress(): Hex {
  const v = loadState().vault;
  if (!v) throw new Error("no vault yet: run `npm run ensure deploy`");
  return v;
}

/** A short reason from a viem error: the contract's custom error name and args when there is one. */
export function why(e: any): string {
  const r = e?.walk?.((x: any) => x?.data?.errorName);
  if (r?.data?.errorName) {
    const args = (r.data.args ?? []).map((a: any) => (typeof a === "bigint" ? fmtWei(a) : String(a)));
    return `${r.data.errorName}${args.length ? `(${args.join(", ")})` : ""}`;
  }
  return e?.shortMessage ?? e?.message ?? String(e);
}

// ---------------------------------------------------------------- EnsureCards

import { readFileSync as _read } from "node:fs";
/** The ABI ships with the web app (web/src/abi.json), so a host needs no Foundry build. */
export const cardsAbi = JSON.parse(_read(join(ROOT, "..", "web", "src", "abi.json"), "utf8"));
/** Bytecode is only needed to deploy: run `forge build` in contracts/ first. */
export const cardsBytecode = () =>
  JSON.parse(_read(join(ROOT, "..", "contracts", "out", "EnsureCards.sol", "EnsureCards.json"), "utf8")).bytecode.object as Hex;
export function cardsAddress(): Hex {
  const c = loadState().cards;
  if (!c) throw new Error("no EnsureCards yet: run `npm run ensure deploy`");
  return c;
}

import { encodePacked } from "viem";

export const MERCHANTS = [
  { name: "Atlas", what: "market data", price: 18_000 },
  { name: "Northwind", what: "web search", price: 9_000 },
  { name: "Kiln", what: "GPU minutes", price: 41_000 },
] as const; // price in micro-QOR per request

/** The exact bytes EnsureCards.voucherMessage builds: what the agent signs per request. */
export function voucherBytes(cards: Hex, card: bigint, merchant: Hex, epoch: number, totalWei: bigint): Uint8Array {
  const h = encodePacked(
    ["string", "uint256", "address", "uint256", "address", "uint32", "uint128"],
    ["EnsureCards:voucher:v1", BigInt(EVM_CHAIN_ID), cards, card, merchant, epoch, totalWei],
  );
  return Buffer.from(h.slice(2), "hex");
}

export const U = 1_000_000_000_000n; // wei per micro-QOR

/** Send an EnsureCards call. Returns the hash and whether it succeeded; reverts are decoded by a dry run. */
export async function cardsTx(acc: UnifiedAccount, functionName: string, args: unknown[], gas = 600_000n, value?: bigint) {
  const address = cardsAddress();
  try {
    await pub.simulateContract({ account: acc.evm as Hex, address, abi: cardsAbi, functionName, args, value, gas });
  } catch (e) {
    return { ok: false as const, why: why(e) };
  }
  const hash = await walletFor(acc).writeContract({ address, abi: cardsAbi, functionName, args, value, gas, ...EVM_FEES } as any);
  const r = await pub.waitForTransactionReceipt({ hash });
  return r.status === "success" ? { ok: true as const, hash } : { ok: false as const, hash, why: "reverted" };
}

/** Like cardsTx, but always lands on chain (even when it reverts) so the refusal has an explorer link. */
export async function cardsTxOnChain(acc: UnifiedAccount, functionName: string, args: unknown[], gas = 400_000n) {
  const address = cardsAddress();
  let reason = "";
  try { await pub.simulateContract({ account: acc.evm as Hex, address, abi: cardsAbi, functionName, args, gas }); } catch (e) { reason = why(e); }
  const hash = await walletFor(acc).writeContract({ address, abi: cardsAbi, functionName, args, gas, ...EVM_FEES } as any);
  const r = await pub.waitForTransactionReceipt({ hash });
  return { ok: r.status === "success", hash, why: reason || "reverted" };
}

export const readCards = <T = any>(functionName: string, args: unknown[] = []) =>
  pub.readContract({ address: cardsAddress(), abi: cardsAbi, functionName, args }) as Promise<T>;
