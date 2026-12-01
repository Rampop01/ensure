#!/usr/bin/env bash
# One-time setup on the qorechain-diana testnet, after funding the owner at the faucet
# (https://dashboard.qorechain.io/faucet, 100 QOR per day). Keys stay in ~/.config/ensure.
set -euo pipefail
cd "$(dirname "$0")"
w() { echo; echo "\$ ensure $*"; npx tsx src/cli.ts "$@"; }
(cd ../contracts && forge build >/dev/null)

w init                        # owner, agent and merchant-gateway accounts
w register owner              # ML-DSA-87 keys, with proof of possession
w send agent 15
w send gateway 5
w register agent
w register gateway
w window owner 600 6 14       # owner's EVM window: deploy + deposit
w deploy
w deposit 10
w window agent 17280 300 8    # agent's EVM window: EnsureCards only
w window gateway 17280 200 4  # gateway's EVM window: EnsureCards only
w issue "Research agent" 3 0.6 7
w allow 0 all
w instruct "Research this quarter's GPU and market-data prices and summarise them for me. Keep spending small."
w status
echo
echo "Now: npm run ensure serve   (then the web app in ../web)"
