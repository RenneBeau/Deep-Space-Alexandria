import { COLUMBUS_5_LCD, LcdContractQueryClient } from "./archive.js";
import type { ContractQueryClient, Work } from "./types.js";

export const MESH_POLICY_VERSION = "mesh-v0";
export const COLUMBUS_5_TRUST_CONTRACT =
  "terra16ntyqqaed0v8wxqw4rcmktdm2xrjhw6japsasa2p4elxtlmqxc3qs2cd0q";

export type TrustVerdict = "endorse" | "reject";
export type TrustClassification = "trusted" | "unreviewed" | "contested" | "excluded";
export type TrustRootMode = "default" | "self" | "none" | "custom";
export type TrustResultView = "trusted" | "unreviewed" | "excluded" | "all";

export interface TrustConfig {
  archive_contract: string;
  admin: string;
  default_root: string;
}

export interface TrustProfile {
  id: "primary";
  rootMode: TrustRootMode;
  roots: string[];
  policyVersion: typeof MESH_POLICY_VERSION;
  resultView: TrustResultView;
}

export type TrustEventAction =
  | { verdict_set: { verdict: TrustVerdict; reason: string | null; evidence: string | null } }
  | "verdict_cleared"
  | { declared_labels_set: { labels: string[] } }
  | { missing_label_voted: { label: string } }
  | { missing_label_vote_cleared: { label: string } }
  | { default_root_updated: { default_root: string } };

export interface TrustEvent {
  id: number;
  issuer: string;
  work_id: number | null;
  block_height: number;
  block_time_seconds: number;
  action: TrustEventAction;
}

export interface TrustSyncResult {
  added: number;
  eventCount: number;
}

export interface MeshWorkResult {
  work: Work;
  classification: TrustClassification;
  support: number;
  rejection: number;
  labels: string[];
  explanations: string[];
}

export type PeerTrustStatus = "root" | "trusted" | "insufficient" | "conflicted" | "disconnected";

export interface PeerTrustNode {
  address: string;
  isRoot: boolean;
  score: number;
  status: PeerTrustStatus;
  overlaps: number;
  agreements: number;
  disagreements: number;
  positiveWeight: number;
  negativeWeight: number;
  branches: string[];
  diagnostics: string[];
}

export interface PeerTrustEdge {
  root: string;
  peer: string;
  workId: number;
  agreement: boolean;
  weight: number;
  timing: "peer-first" | "root-first";
}

export interface PeerTrustGraph {
  policyVersion: typeof MESH_POLICY_VERSION;
  threshold: number;
  roots: string[];
  nodes: PeerTrustNode[];
  edges: PeerTrustEdge[];
}

export interface TrustMeshEvaluation {
  graph: PeerTrustGraph;
  results: MeshWorkResult[];
}

interface IndexedVerdict {
  issuer: string;
  workId: number;
  verdict: TrustVerdict;
  createdEventId: number;
  priorVerdictCount: number;
}

interface ReducedTrustState {
  verdicts: Map<string, IndexedVerdict>;
  declaredLabels: Map<number, string[]>;
  missingLabels: Map<string, { issuer: string; label: string; workId: number }>;
}

export const MESH_TRUST_THRESHOLD = 0.4;

export const createTrustClient = (
  contractAddress = COLUMBUS_5_TRUST_CONTRACT,
): LcdContractQueryClient =>
  new LcdContractQueryClient(contractAddress, COLUMBUS_5_LCD);

export const setVerdictMessage = (
  workId: number,
  verdict: TrustVerdict,
  reason: string | null = null,
  evidence: string | null = null,
): Record<string, unknown> => ({
  set_verdict: { work_id: workId, verdict, reason, evidence },
});

export const clearVerdictMessage = (workId: number): Record<string, unknown> => ({
  clear_verdict: { work_id: workId },
});

export const voteMissingLabelMessage = (
  workId: number,
  label: string,
): Record<string, unknown> => ({
  vote_missing_label: { work_id: workId, label },
});

export const clearMissingLabelVoteMessage = (
  workId: number,
  label: string,
): Record<string, unknown> => ({
  clear_missing_label_vote: { work_id: workId, label },
});

export const setDeclaredLabelsMessage = (
  workId: number,
  labels: string[],
): Record<string, unknown> => ({
  set_declared_labels: { work_id: workId, labels },
});

export interface TrustStorage {
  loadEvents(): Promise<TrustEvent[]>;
  saveEvents(events: TrustEvent[]): Promise<void>;
  loadProfile(): Promise<TrustProfile | null>;
  saveProfile(profile: TrustProfile): Promise<void>;
  clearEvents(): Promise<void>;
}

export class MemoryTrustStorage implements TrustStorage {
  private events: TrustEvent[];
  private profile: TrustProfile | null;

  constructor(events: TrustEvent[] = [], profile: TrustProfile | null = null) {
    this.events = [...events];
    this.profile = profile ? { ...profile, roots: [...profile.roots] } : null;
  }

  async loadEvents(): Promise<TrustEvent[]> {
    return [...this.events];
  }

  async saveEvents(events: TrustEvent[]): Promise<void> {
    const merged = new Map(this.events.map((event) => [event.id, event]));
    for (const event of events) merged.set(event.id, event);
    this.events = [...merged.values()].sort((left, right) => left.id - right.id);
  }

  async loadProfile(): Promise<TrustProfile | null> {
    return this.profile ? { ...this.profile, roots: [...this.profile.roots] } : null;
  }

  async saveProfile(profile: TrustProfile): Promise<void> {
    this.profile = { ...profile, roots: [...profile.roots] };
  }

  async clearEvents(): Promise<void> {
    this.events = [];
  }
}

export class IndexedDbTrustStorage implements TrustStorage {
  readonly databaseName: string;

  constructor(contractAddress: string) {
    this.databaseName = `alexandria-trust-${contractAddress}`;
  }

  async loadEvents(): Promise<TrustEvent[]> {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const request = database.transaction("events", "readonly").objectStore("events").getAll();
      request.onsuccess = () => resolve((request.result as TrustEvent[]).sort((a, b) => a.id - b.id));
      request.onerror = () => reject(request.error ?? new Error("Trust event read failed"));
    });
  }

  async saveEvents(events: TrustEvent[]): Promise<void> {
    if (events.length === 0) return;
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction("events", "readwrite");
      const store = transaction.objectStore("events");
      for (const event of events) store.put(event);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error("Trust event write failed"));
      transaction.onabort = () => reject(transaction.error ?? new Error("Trust event write aborted"));
    });
  }

  async loadProfile(): Promise<TrustProfile | null> {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const request = database.transaction("profiles", "readonly").objectStore("profiles").get("primary");
      request.onsuccess = () => resolve((request.result as TrustProfile | undefined) ?? null);
      request.onerror = () => reject(request.error ?? new Error("Trust profile read failed"));
    });
  }

  async saveProfile(profile: TrustProfile): Promise<void> {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const request = database.transaction("profiles", "readwrite").objectStore("profiles").put(profile);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error ?? new Error("Trust profile write failed"));
    });
  }

  async clearEvents(): Promise<void> {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const request = database.transaction("events", "readwrite").objectStore("events").clear();
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error ?? new Error("Trust event clear failed"));
    });
  }

  private open(): Promise<IDBDatabase> {
    if (typeof indexedDB === "undefined") {
      return Promise.reject(new Error("IndexedDB is unavailable in this environment"));
    }
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.databaseName, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains("events")) {
          request.result.createObjectStore("events", { keyPath: "id" });
        }
        if (!request.result.objectStoreNames.contains("profiles")) {
          request.result.createObjectStore("profiles", { keyPath: "id" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("Trust IndexedDB open failed"));
    });
  }
}

export class PersistentTrustIndex {
  private _events: TrustEvent[];
  private _profile: TrustProfile;

  private constructor(
    readonly client: ContractQueryClient,
    readonly storage: TrustStorage,
    readonly config: TrustConfig,
    events: TrustEvent[],
    profile: TrustProfile,
  ) {
    this._events = [...events].sort((left, right) => left.id - right.id);
    this._profile = profile;
  }

  static async open(
    client: ContractQueryClient,
    storage: TrustStorage,
  ): Promise<PersistentTrustIndex> {
    const config = await client.query<TrustConfig>({ config: {} });
    const storedProfile = await storage.loadProfile();
    const profile = storedProfile ?? {
      id: "primary",
      rootMode: "default",
      roots: [config.default_root],
      policyVersion: MESH_POLICY_VERSION,
      resultView: "trusted",
    };
    if (!storedProfile) await storage.saveProfile(profile);
    return new PersistentTrustIndex(client, storage, config, await storage.loadEvents(), profile);
  }

  get events(): readonly TrustEvent[] {
    return this._events;
  }

  get profile(): TrustProfile {
    return { ...this._profile, roots: [...this._profile.roots] };
  }

  async setProfile(profile: TrustProfile): Promise<void> {
    this._profile = { ...profile, roots: [...profile.roots] };
    await this.storage.saveProfile(this._profile);
  }

  async sync(): Promise<TrustSyncResult> {
    const stats = await this.client.query<{ event_count: number }>({ stats: {} });
    let current = [...this._events];
    if (current.length > stats.event_count || current.at(-1)?.id !== current.length) {
      await this.storage.clearEvents();
      current = [];
    }
    let cursor = current.at(-1)?.id ?? null;
    const additions: TrustEvent[] = [];
    while ((cursor ?? 0) < stats.event_count) {
      const page = await this.client.query<{ events: TrustEvent[] }>({
        list_events: { start_after: cursor, limit: 200 },
      });
      if (page.events.length === 0) throw new Error("trust event log ended before event_count");
      for (const event of page.events) {
        if (event.id !== (cursor ?? 0) + 1) throw new Error("trust event log is not contiguous");
        additions.push(event);
        cursor = event.id;
      }
    }
    if (additions.length > 0) {
      await this.storage.saveEvents(additions);
      this._events = [...current, ...additions];
    }
    return { added: additions.length, eventCount: stats.event_count };
  }
}

const normalizeRoots = (profile: TrustProfile, selfAddress?: string): string[] => {
  if (profile.rootMode === "none") return [];
  if (profile.rootMode === "self") return selfAddress ? [selfAddress] : profile.roots.slice(0, 1);
  return [...new Set(profile.roots.filter(Boolean))];
};

const reduceTrustEvents = (events: readonly TrustEvent[]): ReducedTrustState => {
  const verdicts = new Map<string, IndexedVerdict>();
  const verdictCount = new Map<number, number>();
  const declaredLabels = new Map<number, string[]>();
  const missingLabels = new Map<string, { issuer: string; label: string; workId: number }>();

  for (const event of [...events].sort((left, right) => left.id - right.id)) {
    const workId = event.work_id;
    if (workId === null) continue;
    const verdictKey = `${workId}:${event.issuer}`;
    if (typeof event.action !== "string" && "verdict_set" in event.action) {
      const existing = verdicts.get(verdictKey);
      if (existing) {
        existing.verdict = event.action.verdict_set.verdict;
      } else {
        const priorVerdictCount = verdictCount.get(workId) ?? 0;
        verdicts.set(verdictKey, {
          issuer: event.issuer,
          workId,
          verdict: event.action.verdict_set.verdict,
          createdEventId: event.id,
          priorVerdictCount,
        });
        verdictCount.set(workId, priorVerdictCount + 1);
      }
    } else if (event.action === "verdict_cleared") {
      verdicts.delete(verdictKey);
    } else if (typeof event.action !== "string" && "declared_labels_set" in event.action) {
      declaredLabels.set(workId, [...event.action.declared_labels_set.labels]);
    } else if (typeof event.action !== "string" && "missing_label_voted" in event.action) {
      const label = event.action.missing_label_voted.label;
      missingLabels.set(`${workId}:${label}:${event.issuer}`, { issuer: event.issuer, label, workId });
    } else if (typeof event.action !== "string" && "missing_label_vote_cleared" in event.action) {
      missingLabels.delete(`${workId}:${event.action.missing_label_vote_cleared.label}:${event.issuer}`);
    }
  }
  return { verdicts, declaredLabels, missingLabels };
};

const addPublisherSelfEndorsements = (
  works: readonly Work[],
  source: ReadonlyMap<string, IndexedVerdict>,
): Map<string, IndexedVerdict> => {
  const verdicts = new Map(
    [...source].map(([key, verdict]) => [key, { ...verdict }]),
  );
  for (const work of works) {
    const key = `${work.id}:${work.publisher}`;
    if (verdicts.has(key)) continue;
    for (const verdict of verdicts.values()) {
      if (verdict.workId === work.id) verdict.priorVerdictCount += 1;
    }
    verdicts.set(key, {
      issuer: work.publisher,
      workId: work.id,
      verdict: "endorse",
      createdEventId: 0,
      priorVerdictCount: 0,
    });
  }
  return verdicts;
};

const derivePeerTrustGraph = (
  events: readonly TrustEvent[],
  verdictList: readonly IndexedVerdict[],
  roots: readonly string[],
): { graph: PeerTrustGraph; peerStrength: Map<string, number>; peerBranches: Map<string, Set<string>> } => {
  const rootSet = new Set(roots);
  const verdictByIssuerWork = new Map(verdictList.map((verdict) => [`${verdict.issuer}:${verdict.workId}`, verdict]));
  const peerStrength = new Map<string, number>();
  const peerBranches = new Map<string, Set<string>>();
  const addresses = [...new Set([
    ...roots,
    ...events.map((event) => event.issuer),
    ...verdictList.map((verdict) => verdict.issuer),
  ])].sort();
  const edges: PeerTrustEdge[] = [];
  const nodes: PeerTrustNode[] = [];

  for (const issuer of addresses) {
    if (rootSet.has(issuer)) {
      peerStrength.set(issuer, 1);
      peerBranches.set(issuer, new Set([issuer]));
      nodes.push({
        address: issuer,
        isRoot: true,
        score: 1,
        status: "root",
        overlaps: 0,
        agreements: 0,
        disagreements: 0,
        positiveWeight: 0,
        negativeWeight: 0,
        branches: [issuer],
        diagnostics: ["Selected research root; mesh strength is fixed at 1.00."],
      });
      continue;
    }
    let positive = 0;
    let negative = 0;
    let overlaps = 0;
    let agreements = 0;
    let disagreements = 0;
    const branches = new Set<string>();
    for (const root of roots) {
      for (const candidate of verdictList.filter((verdict) => verdict.issuer === issuer)) {
        const rootVerdict = verdictByIssuerWork.get(`${root}:${candidate.workId}`);
        if (!rootVerdict) continue;
        overlaps += 1;
        branches.add(root);
        const scarcity = 1 / Math.sqrt(1 + candidate.priorVerdictCount);
        const peerFirst = candidate.createdEventId < rootVerdict.createdEventId;
        if (candidate.verdict === rootVerdict.verdict) {
          const weight = scarcity * (peerFirst ? 1 : 0.1);
          positive += weight;
          agreements += 1;
          edges.push({ root, peer: issuer, workId: candidate.workId, agreement: true, weight, timing: peerFirst ? "peer-first" : "root-first" });
        } else {
          const weight = scarcity * 2.5;
          negative += weight;
          disagreements += 1;
          edges.push({ root, peer: issuer, workId: candidate.workId, agreement: false, weight: -weight, timing: peerFirst ? "peer-first" : "root-first" });
        }
      }
    }
    let score = 0;
    if (overlaps > 0) {
      const alignment = positive / Math.max(positive + negative, Number.EPSILON);
      const evidence = positive + negative / 2.5;
      const confidence = evidence / (evidence + 2);
      score = alignment * confidence;
      peerStrength.set(issuer, score);
      peerBranches.set(issuer, branches);
    }
    const diagnostics = overlaps === 0
      ? ["No current verdict overlaps with the selected root, so no trust path can be inferred."]
      : [
          `${agreements} agreement(s) and ${disagreements} disagreement(s) across ${overlaps} overlapping work(s).`,
          score >= MESH_TRUST_THRESHOLD
            ? `Strength ${score.toFixed(2)} reaches the ${MESH_TRUST_THRESHOLD.toFixed(2)} trust threshold.`
            : `Strength ${score.toFixed(2)} is below the ${MESH_TRUST_THRESHOLD.toFixed(2)} trust threshold; more early alignment is needed.`,
        ];
    const status: PeerTrustStatus = overlaps === 0
      ? "disconnected"
      : disagreements > 0 && score < MESH_TRUST_THRESHOLD
        ? "conflicted"
        : score >= MESH_TRUST_THRESHOLD
          ? "trusted"
          : "insufficient";
    nodes.push({
      address: issuer,
      isRoot: false,
      score,
      status,
      overlaps,
      agreements,
      disagreements,
      positiveWeight: positive,
      negativeWeight: negative,
      branches: [...branches].sort(),
      diagnostics,
    });
  }

  edges.sort((left, right) => left.root.localeCompare(right.root) || left.peer.localeCompare(right.peer) || left.workId - right.workId);
  return {
    graph: { policyVersion: MESH_POLICY_VERSION, threshold: MESH_TRUST_THRESHOLD, roots: [...roots], nodes, edges },
    peerStrength,
    peerBranches,
  };
};

export function evaluatePeerTrustGraph(
  works: readonly Work[],
  events: readonly TrustEvent[],
  profile: TrustProfile,
  selfAddress?: string,
): PeerTrustGraph {
  const roots = normalizeRoots(profile, selfAddress);
  const state = reduceTrustEvents(events);
  const verdicts = addPublisherSelfEndorsements(works, state.verdicts);
  return derivePeerTrustGraph(events, [...verdicts.values()], roots).graph;
}

export function evaluateTrustMeshDetailed(
  works: readonly Work[],
  events: readonly TrustEvent[],
  profile: TrustProfile,
  selfAddress?: string,
): TrustMeshEvaluation {
  const roots = normalizeRoots(profile, selfAddress);
  const rootSet = new Set(roots);
  const { verdicts: recordedVerdicts, declaredLabels, missingLabels } = reduceTrustEvents(events);
  const verdicts = addPublisherSelfEndorsements(works, recordedVerdicts);
  const verdictList = [...verdicts.values()];
  const { graph, peerStrength, peerBranches } = derivePeerTrustGraph(events, verdictList, roots);

  if (profile.rootMode === "none") {
    return {
      graph,
      results: works.map((work) => ({
        work,
        classification: "trusted",
        support: 0,
        rejection: 0,
        labels: declaredLabels.get(work.id) ?? [],
        explanations: ["Trust filtering is disabled; this is the complete archive view."],
      })),
    };
  }

  const results = works.map((work) => {
    let support = rootSet.has(work.publisher) ? 1 : peerStrength.get(work.publisher) ?? 0;
    let rejection = 0;
    let directRootRejection = false;
    const supportReasons: string[] = [];
    const rejectionBranches = new Set<string>();
    if (rootSet.has(work.publisher)) supportReasons.push("Published by a selected research root.");

    for (const verdict of verdictList.filter((candidate) => candidate.workId === work.id)) {
      const strength = rootSet.has(verdict.issuer) ? 1 : peerStrength.get(verdict.issuer) ?? 0;
      if (verdict.verdict === "endorse" && strength > support) {
        support = strength;
        supportReasons.push(`${verdict.issuer} endorsed this work with mesh strength ${strength.toFixed(2)}.`);
      }
      if (verdict.verdict === "reject" && strength > 0) {
        rejection = Math.max(rejection, strength);
        if (rootSet.has(verdict.issuer)) directRootRejection = true;
        for (const branch of peerBranches.get(verdict.issuer) ?? []) rejectionBranches.add(branch);
      }
    }

    let classification: TrustClassification = "unreviewed";
    if (directRootRejection || (rejection >= 0.75 && rejectionBranches.size >= 2)) {
      classification = "excluded";
    } else if (support >= MESH_TRUST_THRESHOLD && rejection >= MESH_TRUST_THRESHOLD) {
      classification = "contested";
    } else if (support >= MESH_TRUST_THRESHOLD) {
      classification = "trusted";
    }

    const labels = new Set(declaredLabels.get(work.id) ?? []);
    const votesByLabel = new Map<string, Array<{ issuer: string; strength: number }>>();
    for (const vote of missingLabels.values()) {
      if (vote.workId !== work.id) continue;
      const strength = rootSet.has(vote.issuer) ? 1 : peerStrength.get(vote.issuer) ?? 0;
      const votes = votesByLabel.get(vote.label) ?? [];
      votes.push({ issuer: vote.issuer, strength });
      votesByLabel.set(vote.label, votes);
    }
    const labelReasons: string[] = [];
    for (const [label, votes] of votesByLabel) {
      const directRootVote = votes.some((vote) => rootSet.has(vote.issuer));
      const trustedVotes = votes.filter((vote) => vote.strength > 0);
      const weight = trustedVotes.reduce((total, vote) => total + vote.strength, 0);
      if (directRootVote || (trustedVotes.length >= 2 && weight >= 0.6)) {
        labels.add(label);
        labelReasons.push(`The ${label} label was added by this research mesh.`);
      }
    }

    const explanations = [...supportReasons, ...labelReasons];
    if (classification === "unreviewed") explanations.push("No sufficiently aligned reviewer has endorsed this work yet.");
    if (classification === "contested") explanations.push("Trusted endorsement and rejection signals coexist.");
    if (classification === "excluded") explanations.push("This research mesh crossed its rejection policy.");
    return { work, classification, support, rejection, labels: [...labels].sort(), explanations };
  });
  return { graph, results };
}

export function evaluateTrustMesh(
  works: readonly Work[],
  events: readonly TrustEvent[],
  profile: TrustProfile,
  selfAddress?: string,
): MeshWorkResult[] {
  return evaluateTrustMeshDetailed(works, events, profile, selfAddress).results;
}

export const filterMeshResults = (
  results: readonly MeshWorkResult[],
  view: TrustResultView,
): MeshWorkResult[] => {
  if (view === "all") return [...results];
  if (view === "trusted") return results.filter((result) => result.classification === "trusted" || result.classification === "contested");
  return results.filter((result) => result.classification === view);
};
