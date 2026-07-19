"use client";

import {
  COLUMBUS_5_ARCHIVE_CONTRACT,
  COLUMBUS_5_TRUST_CONTRACT,
  IndexedDbCatalogStorage,
  IndexedDbTrustStorage,
  PersistentCatalogIndex,
  PersistentTrustIndex,
  createColumbus5ArchiveClient,
  createTrustClient,
  evaluatePeerTrustGraph,
  evaluateTrustMesh,
  extractAlexandriaBundleEntry,
  filterMeshResults,
  isAlexandriaBundle,
  parseAlexandriaBundle,
  reconstructWork,
  type ParsedAlexandriaBundle,
  type MeshWorkResult,
  type TrustEvent,
  type TrustProfile,
  type TrustRootMode,
  type TrustResultView,
  type Work,
} from "@deep-space-alexandria/client";
import dynamic from "next/dynamic";
import { startTransition, useDeferredValue, useEffect, useRef, useState } from "react";

import { PeerMesh } from "./peer-mesh";

const TRUST_CONTRACT =
  process.env.NEXT_PUBLIC_ALEXANDRIA_TRUST_CONTRACT ?? COLUMBUS_5_TRUST_CONTRACT;
const PublishPanel = dynamic(
  () => import("./publish-panel").then((module) => module.PublishPanel),
  { ssr: false },
);
const TrustVotePanel = dynamic(
  () => import("./trust-vote-panel").then((module) => module.TrustVotePanel),
  { ssr: false },
);
const WalletControl = dynamic(
  () => import("./wallet-control").then((module) => module.WalletControl),
  { ssr: false },
);

type SyncState = "booting" | "cached" | "syncing" | "current" | "error";

const SAFE_IMAGE_TYPES = new Set([
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const shortHash = (value: string) => `${value.slice(0, 10)}…${value.slice(-8)}`;

export function ArchiveConsole() {
  const [catalog, setCatalog] = useState<PersistentCatalogIndex | null>(null);
  const [works, setWorks] = useState<readonly Work[]>([]);
  const [query, setQuery] = useState("");
  const [syncState, setSyncState] = useState<SyncState>("booting");
  const [chainCount, setChainCount] = useState(0);
  const [lastSync, setLastSync] = useState<Date | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Work | null>(null);
  const [documentText, setDocumentText] = useState<string | null>(null);
  const [documentUrl, setDocumentUrl] = useState<string | null>(null);
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [bundleDocument, setBundleDocument] = useState<ParsedAlexandriaBundle | null>(null);
  const [bundleEntryIndex, setBundleEntryIndex] = useState(0);
  const [verifying, setVerifying] = useState(false);
  const [publisherOpen, setPublisherOpen] = useState(false);
  const [trustIndex, setTrustIndex] = useState<PersistentTrustIndex | null>(null);
  const [trustEvents, setTrustEvents] = useState<readonly TrustEvent[]>([]);
  const [trustProfile, setTrustProfile] = useState<TrustProfile | null>(null);
  const [trustError, setTrustError] = useState<string | null>(null);
  const [rootInput, setRootInput] = useState("");
  const [walletAddress, setWalletAddress] = useState<string | undefined>();
  const syncing = useRef(false);
  const trustSyncing = useRef(false);
  const deferredQuery = useDeferredValue(query);

  const syncCatalog = async (target = catalog) => {
    if (!target || syncing.current) return;
    syncing.current = true;
    setSyncState("syncing");
    setError(null);
    try {
      const result = await target.sync();
      startTransition(() => {
        setWorks([...target.works]);
        setChainCount(result.publishedCount);
        setLastSync(new Date());
        setSyncState("current");
      });
    } catch (syncError) {
      setError(syncError instanceof Error ? syncError.message : String(syncError));
      setSyncState("error");
    } finally {
      syncing.current = false;
    }
  };

  const syncTrust = async (target = trustIndex) => {
    if (!target || trustSyncing.current) return;
    trustSyncing.current = true;
    setTrustError(null);
    try {
      await target.sync();
      startTransition(() => setTrustEvents([...target.events]));
    } catch (syncError) {
      setTrustError(syncError instanceof Error ? syncError.message : String(syncError));
    } finally {
      trustSyncing.current = false;
    }
  };

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setInterval> | undefined;
    const initialize = async () => {
      try {
        const client = createColumbus5ArchiveClient();
        const persistent = await PersistentCatalogIndex.open(
          client,
          new IndexedDbCatalogStorage(),
        );
        if (!active) return;
        setCatalog(persistent);
        setWorks([...persistent.works]);
        setSyncState(persistent.works.length > 0 ? "cached" : "syncing");
        await syncCatalog(persistent);
        timer = setInterval(() => void syncCatalog(persistent), 15_000);
      } catch (initializationError) {
        if (!active) return;
        setError(
          initializationError instanceof Error
            ? initializationError.message
            : String(initializationError),
        );
        setSyncState("error");
      }
    };
    void initialize();
    return () => {
      active = false;
      if (timer) clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!TRUST_CONTRACT) return;
    let active = true;
    let timer: ReturnType<typeof setInterval> | undefined;
    const initialize = async () => {
      try {
        const persistent = await PersistentTrustIndex.open(
          createTrustClient(TRUST_CONTRACT),
          new IndexedDbTrustStorage(TRUST_CONTRACT),
        );
        if (!active) return;
        setTrustIndex(persistent);
        setTrustEvents([...persistent.events]);
        setTrustProfile(persistent.profile);
        setRootInput(persistent.profile.roots.join(", "));
        await syncTrust(persistent);
        timer = setInterval(() => void syncTrust(persistent), 15_000);
      } catch (initializationError) {
        if (!active) return;
        setTrustError(initializationError instanceof Error ? initializationError.message : String(initializationError));
      }
    };
    void initialize();
    return () => {
      active = false;
      if (timer) clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    return () => {
      if (documentUrl) URL.revokeObjectURL(documentUrl);
    };
  }, [documentUrl]);

  const textResults = catalog ? catalog.search(deferredQuery) : [];
  const unfilteredMeshResults: MeshWorkResult[] = trustProfile
    ? evaluateTrustMesh(textResults, trustEvents, trustProfile, walletAddress)
    : textResults.map((work) => ({
        work,
        classification: "trusted",
        support: 0,
        rejection: 0,
        labels: [],
        explanations: [TRUST_CONTRACT ? "Trust index is opening." : "Trust contract is not configured."],
      }));
  const results = trustProfile
    ? filterMeshResults(unfilteredMeshResults, trustProfile.resultView)
    : unfilteredMeshResults;
  const peerGraph = trustProfile
    ? evaluatePeerTrustGraph(works, trustEvents, trustProfile, walletAddress)
    : null;
  const selectedMesh = selected
    ? evaluateTrustMesh(works, trustEvents, trustProfile ?? {
        id: "primary",
        rootMode: "none",
        roots: [],
        policyVersion: "mesh-v0",
        resultView: "all",
      }, walletAddress).find((result) => result.work.id === selected.id)
    : null;
  const lastPosition = works.at(-1)?.catalog_position ?? 0;
  const storedBytes = works.reduce((total, work) => total + work.manifest.stored_size, 0);

  const inspectWork = async (work: Work) => {
    setSelected(work);
    setDocumentText(null);
    setDocumentUrl(null);
    setVerificationError(null);
    setBundleDocument(null);
    setBundleEntryIndex(0);
    setVerifying(true);
    try {
      const bytes = await reconstructWork(createColumbus5ArchiveClient(), work);
      const mediaType = work.metadata.media_type.split(";", 1)[0].toLowerCase();
      if (
        mediaType === "application/vnd.deep-space-alexandria.bundle" ||
        isAlexandriaBundle(bytes)
      ) {
        const bundle = parseAlexandriaBundle(bytes);
        setBundleDocument(bundle);
        showBundleEntry(bundle, 0);
      } else if (SAFE_IMAGE_TYPES.has(mediaType)) {
        const imageBytes = new Uint8Array(bytes.byteLength);
        imageBytes.set(bytes);
        setDocumentUrl(URL.createObjectURL(new Blob([imageBytes.buffer], { type: mediaType })));
      } else {
        const text = mediaType.startsWith("text/")
          ? new TextDecoder().decode(bytes)
          : mediaType === "image/svg+xml"
            ? `Verified ${bytes.length.toLocaleString()} bytes. SVG is archived but not rendered inline because it may contain active content.`
            : `Verified ${bytes.length.toLocaleString()} bytes. Preview is unavailable for this format.`;
        setDocumentText(text);
      }
    } catch (verificationError) {
      setVerificationError(
        verificationError instanceof Error ? verificationError.message : String(verificationError),
      );
    } finally {
      setVerifying(false);
    }
  };

  const showBundleEntry = (bundle: ParsedAlexandriaBundle, entryIndex: number) => {
    setDocumentUrl(null);
    setDocumentText(null);
    setVerificationError(null);
    setBundleEntryIndex(entryIndex);
    try {
      const entry = bundle.manifest.entries[entryIndex];
      const bytes = extractAlexandriaBundleEntry(bundle, entryIndex);
      const mediaType = entry.media_type.split(";", 1)[0].toLowerCase();
      if (SAFE_IMAGE_TYPES.has(mediaType)) {
        const owned = new Uint8Array(bytes.byteLength);
        owned.set(bytes);
        setDocumentUrl(URL.createObjectURL(new Blob([owned.buffer], { type: mediaType })));
      } else if (mediaType.startsWith("text/")) {
        setDocumentText(new TextDecoder().decode(bytes));
      } else {
        setDocumentText(
          `Verified ${entry.size.toLocaleString()} bytes for ${entry.name}. Inline preview is unavailable for ${entry.media_type}.`,
        );
      }
    } catch (entryError) {
      setVerificationError(entryError instanceof Error ? entryError.message : String(entryError));
    }
  };

  const clearCache = async () => {
    if (!catalog) return;
    await catalog.storage.clear();
    window.location.reload();
  };

  const closeReader = () => {
    setSelected(null);
    setDocumentText(null);
    setDocumentUrl(null);
    setVerificationError(null);
    setBundleDocument(null);
    setBundleEntryIndex(0);
  };

  const saveTrustProfile = async (next: TrustProfile) => {
    if (!trustIndex) return;
    setTrustProfile(next);
    await trustIndex.setProfile(next);
  };

  const changeRootMode = (rootMode: TrustRootMode) => {
    if (!trustProfile || !trustIndex) return;
    const roots = rootMode === "default"
      ? [trustIndex.config.default_root]
      : rootMode === "none"
        ? []
        : trustProfile.roots;
    setRootInput(roots.join(", "));
    void saveTrustProfile({ ...trustProfile, rootMode, roots });
  };

  const applyRoots = () => {
    if (!trustProfile) return;
    const roots = [...new Set(rootInput.split(",").map((value) => value.trim()).filter(Boolean))];
    void saveTrustProfile({ ...trustProfile, roots });
  };

  const inspectPeerAsRoot = (address: string) => {
    if (!trustProfile) return;
    setRootInput(address);
    void saveTrustProfile({ ...trustProfile, rootMode: "custom", roots: [address] });
  };

  const changeResultView = (resultView: TrustResultView) => {
    if (!trustProfile) return;
    void saveTrustProfile({ ...trustProfile, resultView });
  };

  return (
    <main className="archive-shell">
      <div className="star-field" aria-hidden="true" />
      <header className="masthead">
        <div className="brand-mark" aria-hidden="true">
          Δ
        </div>
        <div>
          <p className="eyebrow">TERRA CLASSIC · COLUMBUS-5 · ARCHIVE NODE</p>
          <h1>Deep-Space-Alexandria</h1>
          <p className="subtitle">A reader-owned index of immutable records</p>
        </div>
        <div className="header-actions">
          <button className="header-publish" onClick={() => setPublisherOpen(true)}>
            + Publish work
          </button>
          <WalletControl address={walletAddress} onAddressChange={setWalletAddress} />
          <div className={`network-light ${syncState}`}>
            <span /> {syncState}
          </div>
        </div>
      </header>

      <section className="command-deck">
        <label htmlFor="archive-search">Search the local catalog</label>
        <div className="search-line">
          <span aria-hidden="true">alexandria://search/</span>
          <input
            id="archive-search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="title, author, topic, source…"
            autoComplete="off"
          />
          <kbd>{results.length}</kbd>
        </div>
        <p className="search-note">
          Queries run against IndexedDB on this device. No search terms leave your browser.
        </p>
        <div className="trust-filter-deck">
          <div>
            <label htmlFor="trust-root-mode">Research mesh</label>
            <select
              id="trust-root-mode"
              value={trustProfile?.rootMode ?? "none"}
              onChange={(event) => changeRootMode(event.target.value as TrustRootMode)}
              disabled={!trustProfile}
            >
              <option value="default">Default root</option>
              <option value="self">Myself</option>
              <option value="custom">Custom peer(s)</option>
              <option value="none">Nobody · complete archive</option>
            </select>
          </div>
          <div>
            <label htmlFor="trust-result-view">Result class</label>
            <select
              id="trust-result-view"
              value={trustProfile?.resultView ?? "all"}
              onChange={(event) => changeResultView(event.target.value as TrustResultView)}
              disabled={!trustProfile}
            >
              <option value="trusted">Trusted + contested</option>
              <option value="unreviewed">Unreviewed discovery</option>
              <option value="excluded">Excluded by mesh</option>
              <option value="all">All classifications</option>
            </select>
          </div>
          {(trustProfile?.rootMode === "self" || trustProfile?.rootMode === "custom") && (
            <div className="trust-root-entry">
              <label htmlFor="trust-roots">Root wallet{trustProfile.rootMode === "custom" ? "s" : ""}</label>
              <input
                id="trust-roots"
                value={rootInput}
                onChange={(event) => setRootInput(event.target.value)}
                placeholder="terra1…"
              />
              <button onClick={applyRoots}>Apply</button>
            </div>
          )}
          <div className="trust-policy-stamp">
            <span>{trustProfile?.policyVersion ?? "mesh offline"}</span>
            <strong>{trustEvents.length.toLocaleString()} event(s)</strong>
          </div>
        </div>
        {peerGraph && <PeerMesh graph={peerGraph} onUseAsRoot={inspectPeerAsRoot} />}
        {!TRUST_CONTRACT && <p className="trust-warning">Trust mesh awaits a deployed contract address. Showing the complete archive.</p>}
        {trustError && <p className="error-message">Trust index: {trustError}</p>}
      </section>

      <div className="workspace-grid">
        <aside className="telemetry-panel">
          <p className="panel-label">LOCAL NODE TELEMETRY</p>
          <dl>
            <div>
              <dt>Cached works</dt>
              <dd>{works.length}</dd>
            </div>
            <div>
              <dt>Chain works</dt>
              <dd>{chainCount}</dd>
            </div>
            <div>
              <dt>Catalog cursor</dt>
              <dd>{lastPosition}</dd>
            </div>
            <div>
              <dt>Indexed bytes</dt>
              <dd>{storedBytes.toLocaleString()}</dd>
            </div>
            <div>
              <dt>Trust events</dt>
              <dd>{trustEvents.length}</dd>
            </div>
          </dl>
          <div className="sync-block">
            <span>LAST SYNCHRONIZATION</span>
            <strong>{lastSync ? lastSync.toLocaleTimeString() : "awaiting chain"}</strong>
            <small>Polling every 15 seconds</small>
          </div>
          <button className="outline-button" onClick={() => void syncCatalog()} disabled={!catalog}>
            Synchronize now
          </button>
          <button className="text-button" onClick={() => void clearCache()} disabled={!catalog}>
            Rebuild local cache
          </button>
          {error && <p className="error-message">{error}</p>}
          <div className="contract-stamp">
            <span>CONTRACT</span>
            <code title={COLUMBUS_5_ARCHIVE_CONTRACT}>{shortHash(COLUMBUS_5_ARCHIVE_CONTRACT)}</code>
          </div>
        </aside>

        <section className="catalog-panel" aria-live="polite">
          <div className="catalog-heading">
            <div>
              <p className="panel-label">CANONICAL CATALOG</p>
              <h2>{deferredQuery ? `Results for “${deferredQuery}”` : "All indexed works"}</h2>
            </div>
            <span>position ↑</span>
          </div>

          {syncState === "booting" && works.length === 0 ? (
            <div className="empty-state">Opening local archive index…</div>
          ) : results.length === 0 ? (
            <div className="empty-state">No locally indexed record matches this query.</div>
          ) : (
            <ol className="work-list">
              {results.map((result) => (
                <li key={result.work.id}>
                  <button className="work-card" onClick={() => void inspectWork(result.work)}>
                    <span className="position">#{String(result.work.catalog_position).padStart(4, "0")}</span>
                    <span className="work-copy">
                      <strong>{result.work.metadata.title}</strong>
                      <span>{result.work.metadata.authors.join(", ") || "Unknown author"}</span>
                      <small>{result.work.metadata.description || "No description supplied."}</small>
                      <span className={`mesh-classification ${result.classification}`}>{result.classification}</span>
                      {result.labels.length > 0 && <span className="mesh-labels">{result.labels.join(" · ")}</span>}
                    </span>
                    <span className="work-facts">
                      <span>{result.work.metadata.language?.toUpperCase() || "UND"}</span>
                      <span>{result.work.manifest.stored_size.toLocaleString()} B</span>
                      <code>{shortHash(result.work.manifest.content_hash)}</code>
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>

      {selected && (
        <section className="reader-panel">
          <div className="reader-heading">
            <div>
              <p className="panel-label">VERIFIED RECORD · WORK {selected.id}</p>
              <h2>{selected.metadata.title}</h2>
            </div>
            <button className="close-button" onClick={closeReader} aria-label="Close reader">
              ×
            </button>
          </div>
          <div className="record-grid">
            <dl>
              <div><dt>Publisher</dt><dd>{shortHash(selected.publisher)}</dd></div>
              <div><dt>Published block</dt><dd>{selected.published_height}</dd></div>
              <div><dt>Media type</dt><dd>{selected.metadata.media_type}</dd></div>
              <div><dt>SHA-256</dt><dd><code>{selected.manifest.content_hash}</code></dd></div>
              <div><dt>Source</dt><dd>{selected.metadata.source || "Not supplied"}</dd></div>
            </dl>
            <div className="document-viewer">
              <div className="viewer-bar">
                <span>
                  {verifying
                    ? "RECONSTRUCTING FROM CHAIN"
                    : verificationError
                      ? "VERIFICATION FAILED"
                      : "SHA-256 VERIFIED"}
                </span>
                <span>
                  {bundleDocument
                    ? `${bundleDocument.manifest.entries.length} bundled file(s)`
                    : `${selected.manifest.chunk_count} chunk(s)`}
                </span>
              </div>
              {bundleDocument && (
                <div className="bundle-reader-nav">
                  <div>
                    <strong>Bundle contents</strong>
                    <span>File {bundleEntryIndex + 1} of {bundleDocument.manifest.entries.length}</span>
                  </div>
                  <ol>
                    {bundleDocument.manifest.entries.map((entry, index) => (
                      <li key={`${entry.sha256}-${index}`}>
                        <button
                          className={index === bundleEntryIndex ? "active" : ""}
                          onClick={() => showBundleEntry(bundleDocument, index)}
                          title={entry.name}
                        >
                          <span>{String(index + 1).padStart(3, "0")}</span>
                          <strong>{entry.name}</strong>
                          <small>{entry.size.toLocaleString()} B</small>
                        </button>
                      </li>
                    ))}
                  </ol>
                </div>
              )}
              {verifying ? (
                <pre>Requesting immutable bytes…</pre>
              ) : verificationError ? (
                <pre className="verification-failure">{verificationError}</pre>
              ) : documentUrl ? (
                <div className="image-preview">
                  <img src={documentUrl} alt={selected.metadata.title} />
                  <a
                    href={documentUrl}
                    download={
                      bundleDocument
                        ? bundleDocument.manifest.entries[bundleEntryIndex]?.name
                        : selected.metadata.title
                    }
                  >
                    Download verified image
                  </a>
                </div>
              ) : (
                <pre>{documentText}</pre>
              )}
            </div>
          </div>
          {selectedMesh && (
            <section className="mesh-explanation">
              <div>
                <p className="panel-label">PERSONALIZED MESH DECISION</p>
                <strong className={`mesh-classification ${selectedMesh.classification}`}>{selectedMesh.classification}</strong>
              </div>
              <dl>
                <div><dt>Support</dt><dd>{selectedMesh.support.toFixed(2)}</dd></div>
                <div><dt>Rejection</dt><dd>{selectedMesh.rejection.toFixed(2)}</dd></div>
                <div><dt>Effective labels</dt><dd>{selectedMesh.labels.join(", ") || "None"}</dd></div>
              </dl>
              <ul>{selectedMesh.explanations.map((explanation) => <li key={explanation}>{explanation}</li>)}</ul>
            </section>
          )}
          {TRUST_CONTRACT && (
            <TrustVotePanel
              contractAddress={TRUST_CONTRACT}
              publisher={selected.publisher}
              workId={selected.id}
              onWallet={(address) => {
                setWalletAddress(address);
                if (trustProfile?.rootMode === "self") {
                  setRootInput(address);
                  void saveTrustProfile({ ...trustProfile, roots: [address] });
                }
              }}
              onConfirmed={async () => {
                await syncTrust();
              }}
            />
          )}
        </section>
      )}

      {publisherOpen && (
        <PublishPanel
          onClose={() => setPublisherOpen(false)}
          onWalletConnected={setWalletAddress}
          onPublished={async () => {
            await Promise.all([syncCatalog(), syncTrust()]);
          }}
        />
      )}

      <footer>
        <span>INDEXED LOCALLY</span>
        <span>VERIFIED CRYPTOGRAPHICALLY</span>
        <span>RETRIEVED PERMISSIONLESSLY</span>
      </footer>
    </main>
  );
}
