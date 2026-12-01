/// <reference types="vite/client" />
interface ImportMetaEnv {
  readonly VITE_CARDS_ADDRESS?: `0x${string}`;
  readonly VITE_NODE_URL?: string;
}
