"use client";

import { useState } from "react";

import { connectKeplr } from "../lib/terra-wallet";

interface WalletControlProps {
  address?: string;
  onAddressChange: (address?: string) => void;
}

export function WalletControl({ address, onAddressChange }: WalletControlProps) {
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = async () => {
    setConnecting(true);
    setError(null);
    try {
      const connection = await connectKeplr();
      onAddressChange(connection.address);
      connection.client.disconnect();
    } catch (connectionError) {
      setError(connectionError instanceof Error ? connectionError.message : String(connectionError));
    } finally {
      setConnecting(false);
    }
  };

  if (address) {
    return (
      <div className="wallet-control">
        <code title={address}>{address}</code>
        <button onClick={() => onAddressChange(undefined)}>Disconnect</button>
      </div>
    );
  }

  return (
    <div className="wallet-control">
      <button onClick={() => void connect()} disabled={connecting}>
        {connecting ? "Connecting…" : "Connect Keplr"}
      </button>
      {error && <span title={error}>Connection failed</span>}
    </div>
  );
}
