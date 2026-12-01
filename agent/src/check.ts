// Check the live post-quantum precompiles through EnsureCards: a genuine ML-DSA-87
// owner signature must be accepted and a forged one refused (dry runs, no gas spent).
import { pqcSign, generatePqcKeypair } from "@qorechain/sdk";
import { toHex, parseEther, maxUint256, type Hex } from "viem";
import { owner, agent, pub, cardsAbi, cardsAddress, why } from "./lib.js";
const o = await owner(), a = await agent(), C = cardsAddress();
const keys = await pub.readContract({ address: "0x0000000000000000000000000000000000000a02", abi: [{ type: "function", name: "pqcKeyStatus", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }, { type: "uint8" }, { type: "bytes" }, { type: "bool" }] }], functionName: "pqcKeyStatus", args: [o.evm as Hex] });
console.log("owner pqcKeyStatus:", keys[0], "alg", keys[1], "pubkey bytes", (keys[2].length - 2) / 2, "proven", keys[3]);
console.log("owner funds in contract:", await pub.readContract({ address: C, abi: cardsAbi, functionName: "funds", args: [o.evm] }));
const n = await pub.readContract({ address: C, abi: cardsAbi, functionName: "nonces", args: [o.evm] }) as bigint;
const exp = BigInt(Math.floor(Date.now() / 1000) + 7 * 86400);
const args = [o.evm, maxUint256, a.evm, parseEther("6"), parseEther("1.2"), exp, 6 * 3600] as const;
const msg = await pub.readContract({ address: C, abi: cardsAbi, functionName: "cardMessage", args: [...args, n] }) as Hex;
const sig = pqcSign(o.pqc.secretKey, Buffer.from(msg.slice(2), "hex"));
console.log("sig bytes", sig.length);
try { const r = await pub.simulateContract({ account: a.evm as Hex, address: C, abi: cardsAbi, functionName: "setCard", args: [...args, toHex(sig)], gas: 3_000_000n }); console.log("REAL sig accepted -> card id", r.result); } catch (e) { console.log("REAL sig refused:", why(e)); }
const fake = pqcSign(generatePqcKeypair().secretKey, Buffer.from(msg.slice(2), "hex"));
try { await pub.simulateContract({ account: a.evm as Hex, address: C, abi: cardsAbi, functionName: "setCard", args: [...args, toHex(fake)], gas: 3_000_000n }); console.log("FORGED sig accepted (BAD)"); } catch (e) { console.log("FORGED sig refused:", why(e)); }
const gas = await pub.estimateGas({ account: a.evm as Hex, to: C, data: (await import("viem")).encodeFunctionData({ abi: cardsAbi, functionName: "setCard", args: [...args, toHex(sig)] }) }).catch((e) => why(e));
console.log("gas estimate:", gas);
