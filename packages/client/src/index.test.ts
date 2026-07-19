import assert from "node:assert/strict";
import test from "node:test";

import {
  COLUMBUS_5_ARCHIVE_CONTRACT,
  LcdContractQueryClient,
  LocalCatalogIndex,
  MemoryCatalogStorage,
  PersistentCatalogIndex,
  beginUploadMessage,
  prepareUpload,
  reconstructWork,
  storeChunkMessage,
  createAlexandriaBundle,
  extractAlexandriaBundleEntry,
  evaluatePeerTrustGraph,
  evaluateTrustMesh,
  filterMeshResults,
  MemoryTrustStorage,
  parseAlexandriaBundle,
  PersistentTrustIndex,
  setVerdictMessage,
  setDeclaredLabelsMessage,
  voteMissingLabelMessage,
} from "./index.js";
import type { TrustEvent, TrustProfile } from "./trust.js";
import type { ContractQueryClient, Work, WorkMetadata } from "./types.js";

const metadata: WorkMetadata = {
  title: "The Stars of Alexandria",
  authors: ["Hypatia"],
  language: "en",
  publication_date: null,
  topics: ["astronomy", "history"],
  description: "A test document",
  source: null,
  format_disclosures: [],
  media_type: "text/plain",
};

test("prepares Merkle-proven chunks and contract messages", () => {
  const bytes = Buffer.from("Deep Space Alexandria stores complete works on-chain.");
  const upload = prepareUpload(bytes, 12);
  assert.equal(upload.manifest.chunk_count, 5);
  assert.equal(upload.manifest.stored_size, bytes.length);
  assert.equal(upload.manifest.content_hash.length, 64);
  assert.deepEqual(
    (beginUploadMessage(upload, metadata).begin_upload as { metadata: WorkMetadata }).metadata,
    metadata,
  );
  const message = storeChunkMessage(7, upload.chunks[0]);
  assert.equal(
    (message.store_chunk as { work_id: number }).work_id,
    7,
  );
});

test("reconstructs and verifies contract chunks", async () => {
  const bytes = Buffer.from("An immutable test article");
  const upload = prepareUpload(bytes, 7);
  const work: Work = {
    id: 1,
    publisher: "terra1publisher",
    manifest: upload.manifest,
    storage_work_id: 1,
    metadata,
    previous_work_id: null,
    created_height: 10,
    published_height: 20,
    catalog_position: 1,
    status: "published",
  };
  const client: ContractQueryClient = {
    async query<T>(message: Record<string, unknown>): Promise<T> {
      const index = (message.chunk as { index: number }).index;
      return { data: Buffer.from(upload.chunks[index].data).toString("base64") } as T;
    },
  };
  assert.equal(Buffer.from(await reconstructWork(client, work)).toString("hex"), bytes.toString("hex"));
});

test("builds a reproducible searchable local catalog", async () => {
  const bytes = Buffer.from("catalog");
  const work: Work = {
    id: 1,
    publisher: "terra1publisher",
    manifest: prepareUpload(bytes).manifest,
    storage_work_id: 1,
    metadata,
    previous_work_id: null,
    created_height: 10,
    published_height: 20,
    catalog_position: 1,
    status: "published",
  };
  const client: ContractQueryClient = {
    async query<T>(): Promise<T> {
      return { works: [work] } as T;
    },
  };
  const index = await LocalCatalogIndex.build(client);
  assert.equal(index.search("hypatia astronomy").length, 1);
  assert.equal(index.search("biology").length, 0);
});

test("queries smart contract state through an LCD endpoint", async () => {
  let requestedUrl = "";
  const mockFetch: typeof fetch = async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({ data: { works: [] } }), {
      headers: { "content-type": "application/json" },
      status: 200,
    });
  };
  const client = new LcdContractQueryClient(
    COLUMBUS_5_ARCHIVE_CONTRACT,
    "https://lcd.example/",
    mockFetch,
  );
  const response = await client.query<{ works: Work[] }>({
    list_works: { start_after: null, limit: 100 },
  });
  assert.deepEqual(response.works, []);
  assert.match(requestedUrl, /^https:\/\/lcd\.example\/cosmwasm\/wasm\/v1\/contract\//);
  const encodedQuery = requestedUrl.split("/smart/")[1];
  assert.deepEqual(JSON.parse(Buffer.from(decodeURIComponent(encodedQuery), "base64").toString()), {
    list_works: { start_after: null, limit: 100 },
  });
});

test("preserves the required receiver for native-style fetch implementations", async () => {
  const requiredReceiver = { name: "window" };
  const nativeStyleFetch = function (this: unknown): Promise<Response> {
    if (this !== requiredReceiver) throw new TypeError("Illegal invocation");
    return Promise.resolve(new Response(JSON.stringify({ data: { works: [] } })));
  } as typeof fetch;
  const client = new LcdContractQueryClient(
    COLUMBUS_5_ARCHIVE_CONTRACT,
    "https://lcd.example",
    nativeStyleFetch.bind(requiredReceiver),
  );
  const response = await client.query<{ works: Work[] }>({ list_works: {} });
  assert.deepEqual(response.works, []);
});

test("retries transient LCD failures", async () => {
  let attempts = 0;
  const flakyFetch: typeof fetch = async () => {
    attempts += 1;
    if (attempts === 1) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify({ data: { published_count: 1 } }));
  };
  const client = new LcdContractQueryClient(
    COLUMBUS_5_ARCHIVE_CONTRACT,
    "https://lcd.example",
    flakyFetch,
  );
  const response = await client.query<{ published_count: number }>({ stats: {} });
  assert.equal(response.published_count, 1);
  assert.equal(attempts, 2);
});

test("loads cached works and synchronizes only newer catalog positions", async () => {
  const bytes = Buffer.from("catalog");
  const first: Work = {
    id: 1,
    publisher: "terra1publisher",
    manifest: prepareUpload(bytes).manifest,
    storage_work_id: 1,
    metadata,
    previous_work_id: null,
    created_height: 10,
    published_height: 20,
    catalog_position: 1,
    status: "published",
  };
  const second: Work = {
    ...first,
    id: 2,
    metadata: { ...metadata, title: "A newer archive" },
    catalog_position: 2,
  };
  const requestedCursors: Array<number | null> = [];
  const client: ContractQueryClient = {
    async query<T>(message: Record<string, unknown>): Promise<T> {
      if ("stats" in message) return { published_count: 2 } as T;
      const cursor = (message.list_works as { start_after: number | null }).start_after;
      requestedCursors.push(cursor);
      return { works: cursor === 1 ? [second] : [] } as T;
    },
  };
  const index = await PersistentCatalogIndex.open(client, new MemoryCatalogStorage([first]));
  assert.equal(index.search("Hypatia").length, 1);
  assert.deepEqual(await index.sync(), { added: 1, publishedCount: 2 });
  assert.deepEqual(requestedCursors, [1]);
  assert.equal(index.search("newer")[0].id, 2);
});

test("creates and verifies an ordered multi-file Alexandria bundle", () => {
  const first = Buffer.from("page one");
  const second = Buffer.from([1, 2, 3, 4]);
  const bytes = createAlexandriaBundle([
    { name: "001.txt", mediaType: "text/plain", bytes: first },
    { name: "002.bin", mediaType: "application/octet-stream", bytes: second },
  ]);
  const parsed = parseAlexandriaBundle(bytes);
  assert.deepEqual(parsed.manifest.entries.map((entry) => entry.name), ["001.txt", "002.bin"]);
  assert.equal(Buffer.from(extractAlexandriaBundleEntry(parsed, 0)).toString(), "page one");
  assert.deepEqual([...extractAlexandriaBundleEntry(parsed, 1)], [1, 2, 3, 4]);
});

test("builds trust execute messages without client-side scoring fields", () => {
  assert.deepEqual(setVerdictMessage(7, "reject", "forged-source", "ipfs://proof"), {
    set_verdict: {
      work_id: 7,
      verdict: "reject",
      reason: "forged-source",
      evidence: "ipfs://proof",
    },
  });
  assert.deepEqual(voteMissingLabelMessage(7, "nsfw"), {
    vote_missing_label: { work_id: 7, label: "nsfw" },
  });
  assert.deepEqual(setDeclaredLabelsMessage(7, ["violence", "nsfw"]), {
    set_declared_labels: { work_id: 7, labels: ["violence", "nsfw"] },
  });
});

test("synchronizes only contiguous new trust events", async () => {
  const first: TrustEvent = {
    id: 1,
    issuer: "terra1root",
    work_id: 1,
    block_height: 10,
    block_time_seconds: 100,
    action: { verdict_set: { verdict: "endorse", reason: null, evidence: null } },
  };
  const second: TrustEvent = { ...first, id: 2, work_id: 2 };
  const client: ContractQueryClient = {
    async query<T>(message: Record<string, unknown>): Promise<T> {
      if ("config" in message) {
        return {
          archive_contract: COLUMBUS_5_ARCHIVE_CONTRACT,
          admin: "terra1root",
          default_root: "terra1root",
        } as T;
      }
      if ("stats" in message) return { event_count: 2 } as T;
      return { events: [second] } as T;
    },
  };
  const storage = new MemoryTrustStorage([first]);
  const index = await PersistentTrustIndex.open(client, storage);
  assert.deepEqual(await index.sync(), { added: 1, eventCount: 2 });
  assert.deepEqual(index.events.map((event) => event.id), [1, 2]);
  assert.equal(index.profile.rootMode, "default");
});

test("mesh-v0 rewards early alignment and discounts crowd following", () => {
  const makeWork = (id: number, publisher = "terra1unknown"): Work => ({
    id,
    publisher,
    manifest: prepareUpload(Buffer.from(`work-${id}`)).manifest,
    storage_work_id: id,
    metadata: { ...metadata, title: `Work ${id}` },
    previous_work_id: null,
    created_height: id,
    published_height: id + 10,
    catalog_position: id,
    status: "published",
  });
  let eventId = 0;
  const event = (issuer: string, workId: number, verdict: "endorse" | "reject"): TrustEvent => ({
    id: ++eventId,
    issuer,
    work_id: workId,
    block_height: eventId,
    block_time_seconds: eventId,
    action: { verdict_set: { verdict, reason: null, evidence: null } },
  });
  const events: TrustEvent[] = [];
  for (const workId of [1, 2, 3]) {
    events.push(event("terra1early", workId, "endorse"));
    events.push(event("terra1root", workId, "endorse"));
    events.push(event("terra1late", workId, "endorse"));
  }
  events.push(event("terra1early", 4, "endorse"));
  events.push(event("terra1late", 5, "endorse"));
  const profile: TrustProfile = {
    id: "primary",
    rootMode: "default",
    roots: ["terra1root"],
    policyVersion: "mesh-v0",
    resultView: "trusted",
  };
  const results = evaluateTrustMesh(
    [1, 2, 3, 4, 5].map((id) => makeWork(id, `terra1publisher${id}`)),
    events,
    profile,
  );
  assert.equal(results.find((result) => result.work.id === 4)?.classification, "trusted");
  assert.equal(results.find((result) => result.work.id === 5)?.classification, "unreviewed");
  assert.deepEqual(filterMeshResults(results, "trusted").map((result) => result.work.id), [1, 2, 3, 4]);
});

test("peer graph explains insufficient and disconnected trust paths", () => {
  const profile: TrustProfile = {
    id: "primary",
    rootMode: "custom",
    roots: ["terra1root"],
    policyVersion: "mesh-v0",
    resultView: "all",
  };
  const events: TrustEvent[] = [
    {
      id: 1,
      issuer: "terra1peer",
      work_id: 7,
      block_height: 1,
      block_time_seconds: 1,
      action: { verdict_set: { verdict: "endorse", reason: null, evidence: null } },
    },
    {
      id: 2,
      issuer: "terra1root",
      work_id: 7,
      block_height: 2,
      block_time_seconds: 2,
      action: { verdict_set: { verdict: "endorse", reason: null, evidence: null } },
    },
    {
      id: 3,
      issuer: "terra1observer",
      work_id: 8,
      block_height: 3,
      block_time_seconds: 3,
      action: { missing_label_voted: { label: "violence" } },
    },
  ];

  const graph = evaluatePeerTrustGraph([], events, profile);
  const peer = graph.nodes.find((node) => node.address === "terra1peer");
  const observer = graph.nodes.find((node) => node.address === "terra1observer");
  assert.equal(peer?.score, 1 / 3);
  assert.equal(peer?.status, "insufficient");
  assert.deepEqual([peer?.overlaps, peer?.agreements, peer?.disagreements], [1, 1, 0]);
  assert.equal(observer?.status, "disconnected");
  assert.match(observer?.diagnostics[0] ?? "", /No current verdict overlaps/);
  assert.deepEqual(graph.edges.map((edge) => [edge.root, edge.peer, edge.workId, edge.agreement]), [
    ["terra1root", "terra1peer", 7, true],
  ]);
});

test("publisher gains mesh strength when a root endorses self-endorsed works", () => {
  const makeWork = (id: number): Work => ({
    id,
    publisher: "terra1publisher",
    manifest: prepareUpload(Buffer.from(`publisher-work-${id}`)).manifest,
    storage_work_id: id,
    metadata: { ...metadata, title: `Publisher work ${id}` },
    previous_work_id: null,
    created_height: id,
    published_height: id + 1,
    catalog_position: id,
    status: "published",
  });
  const works = [1, 2, 3, 4].map(makeWork);
  const events: TrustEvent[] = [1, 2, 3].map((workId, index) => ({
    id: index + 1,
    issuer: "terra1root",
    work_id: workId,
    block_height: index + 10,
    block_time_seconds: index + 10,
    action: { verdict_set: { verdict: "endorse", reason: null, evidence: null } },
  }));
  const profile: TrustProfile = {
    id: "primary",
    rootMode: "custom",
    roots: ["terra1root"],
    policyVersion: "mesh-v0",
    resultView: "all",
  };

  const graph = evaluatePeerTrustGraph(works, events, profile);
  const publisher = graph.nodes.find((node) => node.address === "terra1publisher");
  assert.equal(publisher?.score, 0.6);
  assert.equal(publisher?.status, "trusted");
  assert.equal(evaluateTrustMesh(works, events, profile)[3]?.classification, "trusted");
});

test("missing-label votes add labels without changing trust classification", () => {
  const work: Work = {
    id: 1,
    publisher: "terra1root",
    manifest: prepareUpload(Buffer.from("labeled work")).manifest,
    storage_work_id: 1,
    metadata,
    previous_work_id: null,
    created_height: 1,
    published_height: 2,
    catalog_position: 1,
    status: "published",
  };
  const events: TrustEvent[] = [{
    id: 1,
    issuer: "terra1root",
    work_id: 1,
    block_height: 3,
    block_time_seconds: 4,
    action: { missing_label_voted: { label: "nsfw" } },
  }];
  const profile: TrustProfile = {
    id: "primary",
    rootMode: "default",
    roots: ["terra1root"],
    policyVersion: "mesh-v0",
    resultView: "trusted",
  };
  const result = evaluateTrustMesh([work], events, profile)[0];
  assert.equal(result.classification, "trusted");
  assert.deepEqual(result.labels, ["nsfw"]);
});
