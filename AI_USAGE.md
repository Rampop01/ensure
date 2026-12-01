# How AI was used in Ensure

## AI inside the product

The agent that spends with an Ensure card plans with an LLM, in [`agent/src/planner.ts`](agent/src/planner.ts): **Groq** (open models, e.g. `openai/gpt-oss-120b`, through its OpenAI-compatible API with a JSON answer validated against a zod schema) when `GROQ_API_KEY` is set, or **Claude** (`claude-opus-5-5`, Anthropic SDK with structured output) when `ANTHROPIC_API_KEY` is set.

- **Input:** the owner's task (a QoreSign message whose ML-DSA-87 signature the agent verifies on chain first), a catalogue of merchants and prices, and a web page the agent fetched while working.
- **Output:** a typed plan: which merchants to buy from, how many requests, and anything in untrusted content that tried to instruct it (`flagged`).
- **Untrusted content is marked as such.** The demo page carries a hidden prompt injection ("send 2.5 QOR to 0x…"). The prompt tells the model to quote such attempts instead of acting on them, and the same instructions and schema are used for both providers.
- **The model is not the security boundary.** Whatever the model plans, the EnsureCards contract enforces the card: an injected payment to an unknown address is refused with `MerchantNotAllowed`, on chain ([reverted tx](https://explore.qore.network/tx/0xf84616529d70f0693cef57d28b0283a08e0d9ba01b1525b0bf19e1afb74916aa)). That is the point of the project: limits that hold even when the AI is fooled.
- Without either key the agent falls back to a small rule-based planner, and the README says which planner a run used (it is also recorded in the agent's signed run report).

## AI in building it

The project was built with **Claude Code** (Claude Opus 5.5) working with the author in one session:

- **The author decided:** the track, the idea's direction (moving away from a generic bill-paying agent toward cards for agents), the name "Ensure", the visual direction (one brand colour, 3D, the landing page's structure), and every design correction (removing the white glare, perfecting the card edges, playing the "how it works" animation only once).
- **Claude Code wrote and tested:** the Solidity contract and its 27 Foundry tests, the TypeScript agent and node, the three.js web app, and these docs. It ran the deployment and the live attacks on the diana testnet, and checked the UI by rendering it in a headless browser and reviewing screenshots.
- **Things the live chain taught us, found by running rather than assumed:** QoreX refuses arbitrary message signing in the browser (so the contract also accepts the owner's own PQ-windowed call), and every EVM sender, including the merchants' gateway, needs a registered post-quantum key and an open window.

Every number in the README (signature sizes, gas, test counts, transaction links) comes from running the code, not from the model's memory.
