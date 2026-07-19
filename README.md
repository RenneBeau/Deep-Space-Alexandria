# Deep-Space-Alexandria Indexer/Publisher

Standalone testing snapshot of the browser indexer and publisher. This folder contains no CosmWasm source, deployment scripts, private deployment state, backend service, or external scan tool.

## Contents

- `frontend/web`: complete Next.js indexer, reader, publisher, wallet, labels, and trust-mesh interface.
- `packages/client`: shared archive transport, IndexedDB indexes, bundle support, contract messages, and mesh evaluation.

The client talks directly to the public Terra Classic RPC/LCD endpoints and deployed Alexandria contracts. No hosted project backend is required.

## Run

Requirements: Node.js 20 or later and npm.

```sh
npm install
npm test
npm run typecheck
npm run build
npm start
```

Open `http://localhost:3000`. The server binds to `0.0.0.0`, so another device on the same network can use the host machine's LAN address. Set `PORT` to override port `3000`.

Publishing and public trust statements require Keplr, Columbus-5 LUNC for network fees, and explicit wallet confirmations. Reading, synchronization, local search, reconstruction, verification, and mesh evaluation do not require a wallet.

## Build

```sh
npm run build
```

The complete static export is written to `frontend/web/out`. `npm start` serves that generated directory and therefore requires `npm run build` first.
