import { SigningCosmWasmClient } from "@cosmjs/cosmwasm-stargate";
import type { OfflineSigner } from "@cosmjs/proto-signing";
import { GasPrice } from "@cosmjs/stargate";

export const CHAIN_ID = "columbus-5";
export const RPC_URL = "https://terra-classic-rpc.publicnode.com:443";
export const LCD_URL = "https://terra-classic-lcd.publicnode.com";

interface KeplrApi {
  enable(chainId: string): Promise<void>;
  experimentalSuggestChain(configuration: Record<string, unknown>): Promise<void>;
  getOfflineSignerAuto(chainId: string): Promise<OfflineSigner>;
}

declare global {
  interface Window {
    keplr?: KeplrApi;
  }
}

export const createSigningClient = (signer: OfflineSigner) =>
  SigningCosmWasmClient.connectWithSigner(RPC_URL, signer, {
    gasPrice: GasPrice.fromString("28.325uluna"),
  });

export async function connectKeplr() {
  if (!window.keplr) {
    throw new Error("Keplr was not detected. Install or unlock the Keplr browser extension.");
  }
  await window.keplr.experimentalSuggestChain({
    chainId: CHAIN_ID,
    chainName: "Terra Classic",
    rpc: RPC_URL,
    rest: LCD_URL,
    bip44: { coinType: 330 },
    bech32Config: {
      bech32PrefixAccAddr: "terra",
      bech32PrefixAccPub: "terrapub",
      bech32PrefixValAddr: "terravaloper",
      bech32PrefixValPub: "terravaloperpub",
      bech32PrefixConsAddr: "terravalcons",
      bech32PrefixConsPub: "terravalconspub",
    },
    currencies: [{ coinDenom: "LUNC", coinMinimalDenom: "uluna", coinDecimals: 6 }],
    feeCurrencies: [
      {
        coinDenom: "LUNC",
        coinMinimalDenom: "uluna",
        coinDecimals: 6,
        gasPriceStep: { low: 28.325, average: 28.325, high: 50 },
      },
    ],
    stakeCurrency: { coinDenom: "LUNC", coinMinimalDenom: "uluna", coinDecimals: 6 },
  });
  await window.keplr.enable(CHAIN_ID);
  const signer = await window.keplr.getOfflineSignerAuto(CHAIN_ID);
  const [account] = await signer.getAccounts();
  if (!account) throw new Error("Keplr did not return a Columbus-5 account.");
  return { address: account.address, client: await createSigningClient(signer), signer };
}
