"use client";

import {
  clearMissingLabelVoteMessage,
  clearVerdictMessage,
  setDeclaredLabelsMessage,
  setVerdictMessage,
  voteMissingLabelMessage,
} from "@deep-space-alexandria/client";
import { useState } from "react";

import { connectKeplr } from "../lib/terra-wallet";

interface TrustVotePanelProps {
  contractAddress: string;
  publisher: string;
  workId: number;
  onConfirmed: () => Promise<void>;
  onWallet: (address: string) => void;
}

const STANDARD_LABELS = ["research", "nsfw", "sexual-content", "violence", "graphic-content"];

export function TrustVotePanel({
  contractAddress,
  publisher,
  workId,
  onConfirmed,
  onWallet,
}: TrustVotePanelProps) {
  const [status, setStatus] = useState("Connect Keplr only when you choose to publish a trust statement.");
  const [submitting, setSubmitting] = useState(false);
  const [customLabel, setCustomLabel] = useState("");
  const [publisherLabels, setPublisherLabels] = useState<string[]>([]);
  const [publisherCustomLabels, setPublisherCustomLabels] = useState("");

  const submit = async (
    message: Record<string, unknown> | Record<string, unknown>[],
    memo: string,
    requiredPublisher?: string,
  ) => {
    setSubmitting(true);
    try {
      setStatus("Connecting to Keplr on Columbus-5…");
      const connection = await connectKeplr();
      onWallet(connection.address);
      if (requiredPublisher && connection.address !== requiredPublisher) {
        connection.client.disconnect();
        throw new Error(`Connect the publisher wallet ${requiredPublisher} to update these labels.`);
      }
      setStatus("Confirm the trust statement and network fee in Keplr.");
      const result = Array.isArray(message)
        ? await connection.client.executeMultiple(
            connection.address,
            message.map((msg) => ({ contractAddress, msg, funds: [] })),
            "auto",
            memo,
          )
        : await connection.client.execute(
            connection.address,
            contractAddress,
            message,
            "auto",
            memo,
          );
      connection.client.disconnect();
      setStatus(`Trust event confirmed: ${result.transactionHash}`);
      await onConfirmed();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const normalizedCustomLabel = customLabel.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  const declaredPublisherLabels = [...new Set([
    ...publisherLabels,
    ...publisherCustomLabels
      .split(",")
      .map((label) => label.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, ""))
      .filter(Boolean),
  ])].sort();

  return (
    <section className="trust-vote-panel">
      <div>
        <p className="panel-label">PUBLIC TRUST STATEMENTS</p>
        <span>Optional actions require a Columbus-5 transaction. Reading remains free.</span>
      </div>
      <div className="verdict-actions">
        <button disabled={submitting} onClick={() => void submit(setVerdictMessage(workId, "endorse"), `Alexandria endorse work ${workId}`)}>Endorse</button>
        <button disabled={submitting} onClick={() => void submit(setVerdictMessage(workId, "reject", "reader-rejection"), `Alexandria reject work ${workId}`)}>Reject</button>
        <button disabled={submitting} onClick={() => void submit(clearVerdictMessage(workId), `Alexandria clear verdict ${workId}`)}>Clear verdict</button>
      </div>
      <div className="missing-label-actions">
        <span>Vote missing label</span>
        {STANDARD_LABELS.map((label) => (
          <button key={label} disabled={submitting} onClick={() => void submit(voteMissingLabelMessage(workId, label), `Alexandria missing ${label} label on ${workId}`)}>{label}</button>
        ))}
        <input value={customLabel} onChange={(event) => setCustomLabel(event.target.value)} placeholder="other-label" disabled={submitting} />
        <button disabled={submitting || !normalizedCustomLabel} onClick={() => void submit(voteMissingLabelMessage(workId, normalizedCustomLabel), `Alexandria missing ${normalizedCustomLabel} label on ${workId}`)}>Add</button>
        <button disabled={submitting || !normalizedCustomLabel} onClick={() => void submit(clearMissingLabelVoteMessage(workId, normalizedCustomLabel), `Alexandria clear ${normalizedCustomLabel} label vote on ${workId}`)}>Clear</button>
      </div>
      <div className="publisher-label-repair">
        <span>Publisher labels and self-endorsement</span>
        <div>
          {STANDARD_LABELS.map((label) => (
            <label key={label} className={publisherLabels.includes(label) ? "selected" : ""}>
              <input
                type="checkbox"
                checked={publisherLabels.includes(label)}
                onChange={() => setPublisherLabels((current) => current.includes(label)
                  ? current.filter((value) => value !== label)
                  : [...current, label])}
                disabled={submitting}
              />
              {label}
            </label>
          ))}
        </div>
        <input
          value={publisherCustomLabels}
          onChange={(event) => setPublisherCustomLabels(event.target.value)}
          placeholder="other-label, research-field"
          disabled={submitting}
        />
        <button
          disabled={submitting}
          onClick={() => void submit(
            [
              setDeclaredLabelsMessage(workId, declaredPublisherLabels),
              setVerdictMessage(workId, "endorse", "publisher-self-endorsement"),
            ],
            `Alexandria repair labels and self-endorsement for ${workId}`,
            publisher,
          )}
        >
          Submit publisher record
        </button>
      </div>
      <p>{status}</p>
    </section>
  );
}
