"use client";

import type { PeerTrustGraph, PeerTrustNode } from "@deep-space-alexandria/client";
import { useEffect, useState } from "react";

interface PeerMeshProps {
  graph: PeerTrustGraph;
  onUseAsRoot: (address: string) => void;
}

const shortAddress = (address: string) => `${address.slice(0, 9)}…${address.slice(-6)}`;

const nodeLabel = (node: PeerTrustNode) => {
  if (node.isRoot) return "ROOT 1.00";
  if (node.status === "disconnected") return "NO PATH";
  return `${node.status.toUpperCase()} ${node.score.toFixed(2)}`;
};

export function PeerMesh({ graph, onUseAsRoot }: PeerMeshProps) {
  const [selectedAddress, setSelectedAddress] = useState<string | null>(null);
  const roots = graph.nodes.filter((node) => node.isRoot);
  const peers = graph.nodes.filter((node) => !node.isRoot);
  const selected = graph.nodes.find((node) => node.address === selectedAddress)
    ?? peers[0]
    ?? roots[0]
    ?? null;
  const rowCount = Math.max(roots.length, peers.length, 1);
  const height = Math.max(270, rowCount * 78 + 70);
  const positions = new Map<string, { x: number; y: number }>();

  roots.forEach((node, index) => {
    positions.set(node.address, { x: 135, y: ((index + 1) * height) / (roots.length + 1) });
  });
  peers.forEach((node, index) => {
    positions.set(node.address, { x: 665, y: ((index + 1) * height) / (peers.length + 1) });
  });

  useEffect(() => {
    if (selectedAddress && !graph.nodes.some((node) => node.address === selectedAddress)) {
      setSelectedAddress(null);
    }
  }, [graph, selectedAddress]);

  const trustedCount = peers.filter((node) => node.status === "trusted").length;
  const disconnectedCount = peers.filter((node) => node.status === "disconnected").length;

  return (
    <section className="peer-mesh-panel" aria-labelledby="peer-mesh-title">
      <header>
        <div>
          <p className="panel-label">PEER ALIGNMENT OBSERVATORY</p>
          <h2 id="peer-mesh-title">Visible research mesh</h2>
        </div>
        <dl>
          <div><dt>Roots</dt><dd>{roots.length}</dd></div>
          <div><dt>Peers</dt><dd>{peers.length}</dd></div>
          <div><dt>Trusted</dt><dd>{trustedCount}</dd></div>
          <div><dt>No path</dt><dd>{disconnectedCount}</dd></div>
        </dl>
      </header>

      {roots.length === 0 ? (
        <div className="mesh-empty">
          Trust filtering is disabled. Select <strong>Custom peer(s)</strong> above, enter a Terra address, and apply it to inspect that peer as the root.
        </div>
      ) : (
        <div className="peer-mesh-body">
          <div className="peer-mesh-map">
            <div className="mesh-axis-label root-axis">SELECTED ROOT</div>
            <div className="mesh-axis-label peer-axis">OBSERVED PEERS</div>
            <svg viewBox={`0 0 800 ${height}`} role="img" aria-label="Peer trust comparison graph">
              {graph.edges.map((edge, index) => {
                const from = positions.get(edge.root);
                const to = positions.get(edge.peer);
                if (!from || !to) return null;
                return (
                  <line
                    key={`${edge.root}:${edge.peer}:${edge.workId}:${index}`}
                    className={edge.agreement ? "mesh-edge agreement" : "mesh-edge disagreement"}
                    x1={from.x + 45}
                    y1={from.y}
                    x2={to.x - 45}
                    y2={to.y}
                  >
                    <title>{`${edge.agreement ? "Agreement" : "Disagreement"} on work ${edge.workId}; ${edge.timing}; weight ${edge.weight.toFixed(2)}`}</title>
                  </line>
                );
              })}
              {graph.nodes.map((node) => {
                const position = positions.get(node.address);
                if (!position) return null;
                const active = selected?.address === node.address;
                return (
                  <g
                    key={node.address}
                    className={`mesh-node ${node.status}${active ? " selected" : ""}`}
                    role="button"
                    tabIndex={0}
                    aria-label={`${node.address}, ${nodeLabel(node)}`}
                    onClick={() => setSelectedAddress(node.address)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") setSelectedAddress(node.address);
                    }}
                    transform={`translate(${position.x} ${position.y})`}
                  >
                    <circle r={active ? 37 : 31} />
                    <text className="mesh-node-address" textAnchor="middle" y="-3">{shortAddress(node.address)}</text>
                    <text className="mesh-node-score" textAnchor="middle" y="13">{nodeLabel(node)}</text>
                  </g>
                );
              })}
            </svg>
            <div className="mesh-legend">
              <span><i className="agreement" /> agreement</span>
              <span><i className="disagreement" /> disagreement</span>
              <span>Threshold {graph.threshold.toFixed(2)}</span>
            </div>
          </div>

          <aside className="peer-mesh-inspector">
            <p className="panel-label">SELECTED PEER</p>
            {selected ? (
              <>
                <code>{selected.address}</code>
                <strong className={selected.status}>{nodeLabel(selected)}</strong>
                <dl>
                  <div><dt>Overlap</dt><dd>{selected.overlaps}</dd></div>
                  <div><dt>Agreement</dt><dd>{selected.agreements}</dd></div>
                  <div><dt>Conflict</dt><dd>{selected.disagreements}</dd></div>
                  <div><dt>Positive weight</dt><dd>{selected.positiveWeight.toFixed(2)}</dd></div>
                  <div><dt>Penalty weight</dt><dd>{selected.negativeWeight.toFixed(2)}</dd></div>
                  <div><dt>Branches</dt><dd>{selected.branches.length}</dd></div>
                </dl>
                <div className="mesh-diagnostics">
                  {selected.diagnostics.map((diagnostic) => <p key={diagnostic}>{diagnostic}</p>)}
                </div>
                {!selected.isRoot && (
                  <button className="mesh-reroot" onClick={() => onUseAsRoot(selected.address)}>
                    Inspect as root
                  </button>
                )}
              </>
            ) : (
              <p>No trust-statement issuers have been indexed yet.</p>
            )}
          </aside>
        </div>
      )}

      <footer className="mesh-policy-note">
        <code>mesh-v0</code> compares each observed peer directly with the selected root. It does not yet propagate trust through a second peer hop.
      </footer>
    </section>
  );
}
