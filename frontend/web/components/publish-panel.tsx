"use client";

import {
  COLUMBUS_5_ARCHIVE_CONTRACT,
  COLUMBUS_5_TRUST_CONTRACT,
  beginUploadMessage,
  createAlexandriaBundle,
  createColumbus5ArchiveClient,
  finalizeWorkMessage,
  prepareUpload,
  setDeclaredLabelsMessage,
  setVerdictMessage,
  storeChunkMessage,
  type Work,
  type WorkMetadata,
} from "@deep-space-alexandria/client";
import type { SigningCosmWasmClient } from "@cosmjs/cosmwasm-stargate";
import { stringToPath } from "@cosmjs/crypto";
import { DirectSecp256k1HdWallet } from "@cosmjs/proto-signing";
import type { FormEvent } from "react";
import { useEffect, useState } from "react";

import { connectKeplr, createSigningClient } from "../lib/terra-wallet";

const UPLOAD_CHUNK_BYTES = 32_000;
const INITIAL_CHUNKS_PER_TRANSACTION = 6;
const GAS_PRICE_ULUNA = 28.325;
const GAS_ADJUSTMENT = 1.3;
const ESTIMATED_FIXED_GAS = 300_000;
const ESTIMATED_TRUST_GAS = 250_000;
const ESTIMATED_CHUNK_GAS = 150_000;
const ESTIMATED_STORAGE_GAS_PER_BYTE = 90;
const OPTIMIZABLE_IMAGE_TYPES = new Set([
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const inferMediaType = (file: File) => {
  if (file.type) return file.type;
  const extension = file.name.split(".").pop()?.toLowerCase();
  return (
    {
      avif: "image/avif",
      bmp: "image/bmp",
      gif: "image/gif",
      jpeg: "image/jpeg",
      jpg: "image/jpeg",
      md: "text/markdown; charset=utf-8",
      pdf: "application/pdf",
      png: "image/png",
      svg: "image/svg+xml",
      txt: "text/plain; charset=utf-8",
      webp: "image/webp",
    }[extension ?? ""] ?? "application/octet-stream"
  );
};

const estimatePublicationLunc = (byteLength: number) => {
  if (byteLength <= 0) return 0;
  const chunks = Math.ceil(byteLength / UPLOAD_CHUNK_BYTES);
  const gas =
    ESTIMATED_FIXED_GAS +
    ESTIMATED_TRUST_GAS +
    chunks * ESTIMATED_CHUNK_GAS +
    byteLength * ESTIMATED_STORAGE_GAS_PER_BYTE;
  return gas * GAS_ADJUSTMENT * GAS_PRICE_ULUNA / 1_000_000;
};

const formatEstimatedLunc = (byteLength: number) =>
  new Intl.NumberFormat(undefined, {
    maximumFractionDigits: estimatePublicationLunc(byteLength) < 10 ? 1 : 0,
  }).format(estimatePublicationLunc(byteLength));

const estimateTransactionCount = (byteLength: number) =>
  3 + Math.ceil(Math.ceil(byteLength / UPLOAD_CHUNK_BYTES) / INITIAL_CHUNKS_PER_TRANSACTION);

interface PublishPanelProps {
  onClose: () => void;
  onPublished: () => Promise<void>;
  onWalletConnected: (address: string) => void;
}

const splitList = (value: string) =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

const STANDARD_PUBLICATION_LABELS = [
  "research",
  "nsfw",
  "sexual-content",
  "violence",
  "graphic-content",
];

async function createOptimizedImage(
  source: File,
  format: "image/jpeg" | "image/webp",
  quality: number,
  maxDimension: string,
) {
  const bitmap = await createImageBitmap(source);
  const limit = maxDimension === "original" ? Infinity : Number(maxDimension);
  const scale = Math.min(1, limit / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas image processing is unavailable.");
  if (format === "image/jpeg") {
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
  }
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error("The browser could not encode this image."))),
      format,
      quality / 100,
    );
  });
  const extension = format === "image/webp" ? "webp" : "jpg";
  const baseName = source.name.replace(/\.[^.]+$/, "") || "alexandria-image";
  return {
    dimensions: [width, height] as [number, number],
    file: new File([blob], `${baseName}.optimized.${extension}`, {
      lastModified: Date.now(),
      type: format,
    }),
  };
}

const findEventAttribute = (
  events: readonly { type: string; attributes: readonly { key: string; value: string }[] }[],
  type: string,
  key: string,
) => events.find((event) => event.type === type)?.attributes.find((item) => item.key === key)?.value;

const wait = (milliseconds: number) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function findIncompleteUpload(address: string, blobId: string) {
  const client = createColumbus5ArchiveClient();
  let cursor: number | null = null;
  let match: Work | undefined;
  for (;;) {
    const page: { works: Work[] } = await client.query<{ works: Work[] }>({
      list_uploads: { start_after: cursor, limit: 100 },
    });
    for (const work of page.works) {
      if (
        work.publisher === address &&
        work.manifest.blob_id === blobId &&
        work.status !== "published"
      ) {
        match = work;
      }
    }
    if (page.works.length < 100) return match;
    cursor = page.works.at(-1)?.id ?? null;
  }
}

async function connectTemporaryMnemonic(mnemonic: string) {
  const signer = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, {
    hdPaths: [stringToPath("m/44'/330'/0'/0/0")],
    prefix: "terra",
  });
  const [account] = await signer.getAccounts();
  if (!account) throw new Error("The mnemonic did not derive a Terra account.");
  return { address: account.address, client: await createSigningClient(signer), signer };
}

export function PublishPanel({ onClose, onPublished, onWalletConnected }: PublishPanelProps) {
  const [file, setFile] = useState<File | null>(null);
  const [bundleFiles, setBundleFiles] = useState<File[]>([]);
  const [bundleSourceFiles, setBundleSourceFiles] = useState<File[]>([]);
  const [bundleOptimization, setBundleOptimization] = useState<{
    format: "image/jpeg" | "image/webp";
    quality: number;
    maxDimension: string;
  } | null>(null);
  const [originalFile, setOriginalFile] = useState<File | null>(null);
  const [optimizedFile, setOptimizedFile] = useState<File | null>(null);
  const [imageMode, setImageMode] = useState<"original" | "optimized">("original");
  const [outputFormat, setOutputFormat] = useState<"image/jpeg" | "image/webp">("image/webp");
  const [quality, setQuality] = useState(82);
  const [maxDimension, setMaxDimension] = useState("2048");
  const [originalPreviewUrl, setOriginalPreviewUrl] = useState<string | null>(null);
  const [processedPreviewUrl, setProcessedPreviewUrl] = useState<string | null>(null);
  const [originalDimensions, setOriginalDimensions] = useState<[number, number] | null>(null);
  const [processedDimensions, setProcessedDimensions] = useState<[number, number] | null>(null);
  const [optimizedSettings, setOptimizedSettings] = useState<{
    format: "image/jpeg" | "image/webp";
    quality: number;
    dimensions: [number, number];
  } | null>(null);
  const [processingImage, setProcessingImage] = useState(false);
  const [pdfMode, setPdfMode] = useState<"structural" | "raster">("raster");
  const [pdfDpi, setPdfDpi] = useState(120);
  const [pdfQuality, setPdfQuality] = useState(72);
  const [pdfPageCount, setPdfPageCount] = useState<number | null>(null);
  const [pdfSettings, setPdfSettings] = useState<{
    mode: "structural" | "raster";
    dpi: number;
    quality: number;
    pageCount: number;
  } | null>(null);
  const [title, setTitle] = useState("");
  const [authors, setAuthors] = useState("");
  const [language, setLanguage] = useState("");
  const [publicationDate, setPublicationDate] = useState("");
  const [topics, setTopics] = useState("");
  const [description, setDescription] = useState("");
  const [source, setSource] = useState("");
  const [disclosures, setDisclosures] = useState("");
  const [contentLabels, setContentLabels] = useState<string[]>([]);
  const [customLabels, setCustomLabels] = useState("");
  const [labelsConfirmed, setLabelsConfirmed] = useState(false);
  const [status, setStatus] = useState("Select a complete work and describe its provenance.");
  const [publishing, setPublishing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [transactionHashes, setTransactionHashes] = useState<string[]>([]);
  const [signerMode, setSignerMode] = useState<"keplr" | "mnemonic">("keplr");
  const [mnemonic, setMnemonic] = useState("");
  const publicationLabels = [...new Set([
    ...contentLabels,
    ...splitList(customLabels)
      .map((label) => label.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, ""))
      .filter(Boolean),
  ])].sort();

  const toggleContentLabel = (label: string) => {
    setLabelsConfirmed(false);
    setContentLabels((current) =>
      current.includes(label)
        ? current.filter((value) => value !== label)
        : [...current, label],
    );
  };
  const applyCompressionPreset = (preset: "balanced" | "compact" | "extreme") => {
    if (preset === "balanced") {
      setMaxDimension("1600");
      setQuality(72);
    } else if (preset === "compact") {
      setMaxDimension("1024");
      setQuality(48);
    } else {
      setMaxDimension("640");
      setQuality(24);
    }
  };

  useEffect(() => {
    return () => {
      if (originalPreviewUrl) URL.revokeObjectURL(originalPreviewUrl);
    };
  }, [originalPreviewUrl]);

  useEffect(() => {
    return () => {
      if (processedPreviewUrl) URL.revokeObjectURL(processedPreviewUrl);
    };
  }, [processedPreviewUrl]);

  const selectFile = async (selected: File | null) => {
    setBundleFiles([]);
    setBundleSourceFiles([]);
    setBundleOptimization(null);
    setFile(selected);
    setOriginalFile(selected);
    setOptimizedFile(null);
    setOptimizedSettings(null);
    setImageMode("original");
    setProcessedPreviewUrl(null);
    setProcessedDimensions(null);
    setOriginalDimensions(null);
    setPdfPageCount(null);
    setPdfSettings(null);
    setOriginalPreviewUrl(selected ? URL.createObjectURL(selected) : null);
    if (!selected || !OPTIMIZABLE_IMAGE_TYPES.has(inferMediaType(selected))) return;
    try {
      const bitmap = await createImageBitmap(selected);
      setOriginalDimensions([bitmap.width, bitmap.height]);
      setProcessedDimensions([bitmap.width, bitmap.height]);
      bitmap.close();
    } catch {
      setStatus("The file is selected, but this browser could not decode it for optimization.");
    }
  };

  const buildBundle = async (selectedFiles: File[]) => {
    if (selectedFiles.length === 0) return void selectFile(null);
    if (selectedFiles.length === 1) return void selectFile(selectedFiles[0]);
    setProcessingImage(true);
    setStatus(`Building an ordered ${selectedFiles.length}-file Alexandria Bundle locally…`);
    try {
      const inputs = await Promise.all(
        selectedFiles.map(async (selected) => ({
          name: selected.name,
          mediaType: inferMediaType(selected),
          bytes: new Uint8Array(await selected.arrayBuffer()),
        })),
      );
      const bundle = createAlexandriaBundle(inputs);
      const owned = new Uint8Array(bundle.byteLength);
      owned.set(bundle);
      const bundledFile = new File([owned.buffer], "alexandria-multifile-bundle.dsa", {
        lastModified: Date.now(),
        type: "application/vnd.deep-space-alexandria.bundle",
      });
      setBundleFiles(selectedFiles);
      setFile(bundledFile);
      setOriginalFile(null);
      setOptimizedFile(null);
      setOptimizedSettings(null);
      setImageMode("original");
      setOriginalPreviewUrl(null);
      setProcessedPreviewUrl(null);
      setOriginalDimensions(null);
      setProcessedDimensions(null);
      setPdfPageCount(null);
      setPdfSettings(null);
      setStatus(
        `Bundle ready: ${selectedFiles.length} files, ${bundledFile.size.toLocaleString()} total bytes.`,
      );
    } catch (bundleError) {
      setStatus(bundleError instanceof Error ? bundleError.message : String(bundleError));
    } finally {
      setProcessingImage(false);
    }
  };

  const selectFiles = (selectedFiles: File[]) => {
    const ordered = [...selectedFiles].sort((left, right) =>
      left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" }),
    );
    if (ordered.length > 1) {
      setBundleSourceFiles(ordered);
      setBundleOptimization(null);
    }
    void buildBundle(ordered);
  };

  const moveBundleFile = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= bundleFiles.length) return;
    const reordered = [...bundleFiles];
    [reordered[index], reordered[target]] = [reordered[target], reordered[index]];
    const reorderedSources = [...bundleSourceFiles];
    [reorderedSources[index], reorderedSources[target]] = [reorderedSources[target], reorderedSources[index]];
    setBundleSourceFiles(reorderedSources);
    void buildBundle(reordered);
  };

  const removeBundleFile = (index: number) => {
    setBundleSourceFiles(bundleSourceFiles.filter((_, fileIndex) => fileIndex !== index));
    void buildBundle(bundleFiles.filter((_, fileIndex) => fileIndex !== index));
  };

  const useOriginal = () => {
    setImageMode("original");
    setFile(originalFile);
    setProcessedDimensions(originalDimensions);
    setStatus("Original bytes selected. No transformation will be applied.");
  };

  const useOptimized = () => {
    if (optimizedFile) {
      setFile(optimizedFile);
      setImageMode("optimized");
      setStatus("The generated optimized derivative is selected for publication.");
    } else {
      void optimizeImage();
    }
  };

  const optimizeImage = async () => {
    if (!originalFile) return;
    setProcessingImage(true);
    setStatus("Generating the optimized derivative locally…");
    try {
      const { file: optimized, dimensions } = await createOptimizedImage(
        originalFile,
        outputFormat,
        quality,
        maxDimension,
      );
      setFile(optimized);
      setOptimizedFile(optimized);
      setImageMode("optimized");
      setProcessedPreviewUrl(URL.createObjectURL(optimized));
      setProcessedDimensions(dimensions);
      setOptimizedSettings({ format: outputFormat, quality, dimensions });
      const saved = Math.round((1 - optimized.size / originalFile.size) * 100);
      setStatus(
        saved >= 0
          ? `Optimized derivative ready: ${saved}% fewer bytes.`
          : "The optimized derivative is larger than the original; use original bytes instead.",
      );
    } catch (optimizationError) {
      setStatus(optimizationError instanceof Error ? optimizationError.message : String(optimizationError));
    } finally {
      setProcessingImage(false);
    }
  };

  const optimizeBundleImages = async () => {
    if (bundleSourceFiles.length < 2) return;
    setProcessingImage(true);
    try {
      const derivatives: File[] = [];
      let transformed = 0;
      for (let index = 0; index < bundleSourceFiles.length; index += 1) {
        const sourceFile = bundleSourceFiles[index];
        if (!OPTIMIZABLE_IMAGE_TYPES.has(inferMediaType(sourceFile))) {
          derivatives.push(sourceFile);
          continue;
        }
        setStatus(`Compressing bundle image ${index + 1} of ${bundleSourceFiles.length}…`);
        const derivative = await createOptimizedImage(sourceFile, outputFormat, quality, maxDimension);
        if (derivative.file.size < sourceFile.size) {
          derivatives.push(derivative.file);
          transformed += 1;
        } else {
          derivatives.push(sourceFile);
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      await buildBundle(derivatives);
      setBundleOptimization({ format: outputFormat, quality, maxDimension });
      const originalBytes = bundleSourceFiles.reduce((sum, entry) => sum + entry.size, 0);
      const derivativeBytes = derivatives.reduce((sum, entry) => sum + entry.size, 0);
      const saved = Math.max(0, Math.round((1 - derivativeBytes / originalBytes) * 100));
      setStatus(
        `${transformed} of ${bundleSourceFiles.length} files compressed; source payload reduced by ${saved}%.`,
      );
    } catch (bundleError) {
      setStatus(bundleError instanceof Error ? bundleError.message : String(bundleError));
    } finally {
      setProcessingImage(false);
    }
  };

  const restoreBundleOriginals = async () => {
    if (bundleSourceFiles.length < 2) return;
    await buildBundle(bundleSourceFiles);
    setBundleOptimization(null);
    setStatus("Original bytes restored for every bundled file.");
  };

  const optimizeSelectedPdf = async () => {
    if (!originalFile) return;
    setProcessingImage(true);
    setStatus("Loading the PDF compression engine…");
    try {
      const { optimizePdf } = await import("../lib/pdf-optimizer");
      const source = new Uint8Array(await originalFile.arrayBuffer());
      const result = await optimizePdf(source, {
        mode: pdfMode,
        dpi: pdfDpi,
        quality: pdfQuality,
        onProgress: (completed, total) => {
          setStatus(
            pdfMode === "raster"
              ? `Rasterizing PDF page ${completed} of ${total}…`
              : `Rewriting ${total}-page PDF structure…`,
          );
        },
      });
      const owned = new Uint8Array(result.bytes.byteLength);
      owned.set(result.bytes);
      const baseName = originalFile.name.replace(/\.pdf$/i, "") || "alexandria-document";
      const optimized = new File([owned.buffer], `${baseName}.optimized.pdf`, {
        lastModified: Date.now(),
        type: "application/pdf",
      });
      setOptimizedFile(optimized);
      setFile(optimized);
      setImageMode("optimized");
      setOriginalPreviewUrl(URL.createObjectURL(result.originalPreview));
      setProcessedPreviewUrl(URL.createObjectURL(result.outputPreview));
      setPdfPageCount(result.pageCount);
      setPdfSettings({ mode: pdfMode, dpi: pdfDpi, quality: pdfQuality, pageCount: result.pageCount });
      const saved = Math.round((1 - optimized.size / originalFile.size) * 100);
      setStatus(
        saved >= 0
          ? `PDF derivative ready: ${saved}% fewer bytes across ${result.pageCount} pages.`
          : "The optimized PDF is larger than the original; publish original bytes instead.",
      );
    } catch (pdfError) {
      setStatus(pdfError instanceof Error ? pdfError.message : String(pdfError));
    } finally {
      setProcessingImage(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!file) return setStatus("Select a file before publishing.");
    if (!title.trim()) return setStatus("A title is required.");
    if (!labelsConfirmed) return setStatus("Review and confirm the content labels before publishing.");
    if (publicationLabels.length > 32 || publicationLabels.some((label) => label.length > 64)) {
      return setStatus("Use no more than 32 labels, with at most 64 characters per label.");
    }
    setPublishing(true);
    setProgress(0);
    setTransactionHashes([]);
    try {
      setStatus("Calculating SHA-256 and Merkle proofs locally…");
      const bytes = new Uint8Array(await file.arrayBuffer());
      const upload = prepareUpload(bytes, UPLOAD_CHUNK_BYTES);
      const metadata: WorkMetadata = {
        title: title.trim(),
        authors: splitList(authors),
        language: language.trim() || null,
        publication_date: publicationDate.trim() || null,
        topics: splitList(topics),
        description: description.trim() || null,
        source: source.trim() || null,
        format_disclosures: [
          ...splitList(disclosures),
          ...(bundleFiles.length > 1
            ? [`Alexandria Bundle v1 containing ${bundleFiles.length} ordered files with per-file SHA-256 digests`]
            : []),
          ...(bundleFiles.length > 1 && bundleOptimization
            ? [
                `Browser-compressed ${bundleFiles.filter((entry, index) => entry !== bundleSourceFiles[index]).length} bundled images as ${bundleOptimization.format === "image/webp" ? "WebP" : "JPEG"} at ${bundleOptimization.quality}% quality with ${bundleOptimization.maxDimension === "original" ? "original dimensions" : `${bundleOptimization.maxDimension}px maximum dimensions`}; derivatives that were not smaller retained their original bytes`,
              ]
            : []),
          ...(imageMode === "optimized" && file === optimizedFile && originalFile && optimizedSettings
            ? [
                `Browser-generated ${optimizedSettings.format === "image/webp" ? "WebP" : "JPEG"} derivative of ${originalFile.name}`,
                `Image transformed from ${originalDimensions?.[0] ?? "unknown"}x${originalDimensions?.[1] ?? "unknown"} to ${optimizedSettings.dimensions[0]}x${optimizedSettings.dimensions[1]} at ${optimizedSettings.quality}% encoder quality`,
              ]
            : []),
          ...(imageMode === "optimized" && file === optimizedFile && originalFile && pdfSettings
            ? pdfSettings.mode === "raster"
              ? [
                  `Browser-generated rasterized PDF derivative of ${originalFile.name}`,
                  `${pdfSettings.pageCount} pages rendered at ${pdfSettings.dpi} DPI and ${pdfSettings.quality}% JPEG quality; searchable text, links, forms, and vector structure are not preserved`,
                ]
              : [
                  `Browser-generated structurally optimized PDF derivative of ${originalFile.name}`,
                  `${pdfSettings.pageCount}-page PDF rewritten with compressed object streams while preserving page content`,
                ]
            : []),
        ],
        media_type: inferMediaType(file),
      };

      if (signerMode === "mnemonic" && mnemonic.trim().split(/\s+/).length < 12) {
        throw new Error("Enter a valid temporary mnemonic with at least 12 words.");
      }
      setStatus(
        signerMode === "keplr"
          ? "Connecting to Keplr on Columbus-5…"
          : "Deriving the temporary Terra signer in browser memory…",
      );
      const connection =
        signerMode === "keplr"
          ? await connectKeplr()
          : await connectTemporaryMnemonic(mnemonic.trim());
      setMnemonic("");
      const queryClient = createColumbus5ArchiveClient();
      const { address, signer } = connection;
      onWalletConnected(address);
      let signingClient = connection.client;
      const withSequenceRetry = async <T,>(
        operation: (activeClient: SigningCosmWasmClient) => Promise<T>,
      ): Promise<T> => {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          try {
            return await operation(signingClient);
          } catch (operationError) {
            const message = operationError instanceof Error ? operationError.message : String(operationError);
            const sequenceIsStale = /account sequence mismatch|incorrect account sequence|signature verification failed/i.test(message);
            if (!sequenceIsStale || attempt === 4) throw operationError;
            setStatus("RPC account sequence is catching up. Waiting one block before retry…");
            await wait(7_000);
            signingClient.disconnect();
            signingClient = await createSigningClient(signer);
          }
        }
        throw new Error("Sequence retry limit reached.");
      };

      let work = await findIncompleteUpload(address, upload.manifest.blob_id);
      if (work) {
        setStatus(`Resuming existing work ${work.id} from its confirmed on-chain progress…`);
      } else {
        setStatus(
          signerMode === "keplr"
            ? "Publishing the immutable manifest. Confirm the transaction in Keplr."
            : "Publishing the immutable manifest with the temporary signer…",
        );
        const beginResult = await withSequenceRetry((activeClient) =>
          activeClient.execute(
            address,
            COLUMBUS_5_ARCHIVE_CONTRACT,
            beginUploadMessage(upload, metadata),
            "auto",
            `Alexandria manifest: ${title.trim()}`,
          ),
        );
        const workIdValue = findEventAttribute(beginResult.events, "wasm", "work_id");
        if (!workIdValue) throw new Error("The manifest transaction did not return a work ID.");
        setTransactionHashes([beginResult.transactionHash]);
        work = await queryClient.query<Work>({ work: { work_id: Number(workIdValue) } });
      }

      const workId = work.id;
      const blob = await queryClient.query<{ received_chunks: number; complete: boolean }>({
        blob: { work_id: workId },
      });
      const confirmedChunks = blob.received_chunks;
      setProgress(Math.round((confirmedChunks / upload.chunks.length) * 90));

      const created = await queryClient.query<Work>({ work: { work_id: workId } });
      if (created.status !== "published") {
        let offset = confirmedChunks;
        let batchSize = INITIAL_CHUNKS_PER_TRANSACTION;
        let noProgressFailures = 0;
        while (offset < upload.chunks.length) {
          const batch = upload.chunks.slice(offset, offset + batchSize);
          setStatus(
            signerMode === "keplr"
              ? `Storing chunks ${offset + 1}–${offset + batch.length} of ${upload.chunks.length}. Confirm in Keplr.`
              : `Storing chunks ${offset + 1}–${offset + batch.length} of ${upload.chunks.length}…`,
          );
          try {
            const result = await withSequenceRetry((activeClient) =>
              activeClient.executeMultiple(
                address,
                batch.map((chunk) => ({
                  contractAddress: COLUMBUS_5_ARCHIVE_CONTRACT,
                  msg: storeChunkMessage(workId, chunk),
                  funds: [],
                })),
                "auto",
                `Alexandria work ${workId}: chunks ${offset}-${offset + batch.length - 1}`,
              ),
            );
            setTransactionHashes((hashes) => [...hashes, result.transactionHash]);
            offset += batch.length;
            noProgressFailures = 0;
            setStatus(`Confirmed through chunk ${offset}. Waiting for RPC replicas to converge…`);
            await wait(2_500);
          } catch (batchError) {
            const message = batchError instanceof Error ? batchError.message : String(batchError);
            if (!message.includes("503") && !message.includes("Bad status on response")) {
              throw batchError;
            }

            setStatus("RPC returned an ambiguous 503. Checking confirmed on-chain progress…");
            let chainProgress = offset;
            for (let attempt = 0; attempt < 5 && chainProgress === offset; attempt += 1) {
              await wait(3_000);
              try {
                const current = await queryClient.query<{ received_chunks: number }>({
                  blob: { work_id: workId },
                });
                chainProgress = current.received_chunks;
              } catch {
                // The same provider may still be recovering; retry the progress query.
              }
            }
            if (chainProgress > offset) {
              offset = chainProgress;
              noProgressFailures = 0;
              setStatus(`The transaction was included despite the 503. Resuming at chunk ${offset + 1}.`);
            } else {
              noProgressFailures += 1;
              batchSize = Math.max(1, Math.floor(batchSize / 2));
              if (batchSize === 1 && noProgressFailures >= 4) {
                throw new Error("The RPC remained unavailable after four reconciled retries. Try again later to resume safely.");
              }
              setStatus(`No new chunks were confirmed. Retrying with ${batchSize} chunk(s) per transaction.`);
            }
            signingClient.disconnect();
            signingClient = await createSigningClient(signer);
          }
          setProgress(5 + Math.round((offset / upload.chunks.length) * 85));
        }

        setStatus(
          signerMode === "keplr"
            ? "Finalizing the catalog entry. Confirm the final transaction in Keplr."
            : "Finalizing the catalog entry…",
        );
        const finalResult = await withSequenceRetry((activeClient) =>
          activeClient.execute(
            address,
            COLUMBUS_5_ARCHIVE_CONTRACT,
            finalizeWorkMessage(workId),
            "auto",
            `Alexandria publish work ${workId}`,
          ),
        );
        setTransactionHashes((hashes) => [...hashes, finalResult.transactionHash]);
      }

      const published = await queryClient.query<Work>({ work: { work_id: workId } });
      if (published.status !== "published") throw new Error("The work did not reach published status.");
      if (published.publisher !== address) throw new Error("The connected signer is not this work's publisher.");
      let labelWarning: string | null = null;
      setStatus(
        signerMode === "keplr"
          ? "Waiting for RPC convergence before recording labels and self-endorsement…"
          : "Waiting for RPC convergence before recording labels and self-endorsement…",
      );
      try {
        await wait(7_000);
        signingClient.disconnect();
        signingClient = await createSigningClient(signer);
        setStatus(
          signerMode === "keplr"
            ? "Confirm publisher labels and self-endorsement in Keplr."
            : "Recording publisher labels and self-endorsement with the temporary signer…",
        );
        const labelResult = await withSequenceRetry((activeClient) =>
          activeClient.executeMultiple(
            address,
            [
              {
                contractAddress: COLUMBUS_5_TRUST_CONTRACT,
                msg: setDeclaredLabelsMessage(workId, publicationLabels),
                funds: [],
              },
              {
                contractAddress: COLUMBUS_5_TRUST_CONTRACT,
                msg: setVerdictMessage(workId, "endorse", "publisher-self-endorsement"),
                funds: [],
              },
            ],
            "auto",
            `Alexandria labels and self-endorsement for work ${workId}`,
          ),
        );
        setTransactionHashes((hashes) => [...hashes, labelResult.transactionHash]);
      } catch (labelError) {
        labelWarning = labelError instanceof Error ? labelError.message : String(labelError);
      }
      setProgress(100);
      setStatus(
        labelWarning
          ? `Work ${workId} is published, but its labels and self-endorsement failed: ${labelWarning}`
          : `Work ${workId} is published, SHA-256 committed, labeled, and self-endorsed on Columbus-5.`,
      );
      await onPublished();
    } catch (publishError) {
      setStatus(publishError instanceof Error ? publishError.message : String(publishError));
    } finally {
      setPublishing(false);
    }
  };

  return (
    <div className="publish-overlay" role="dialog" aria-modal="true" aria-labelledby="publish-title">
      <section className="publish-panel">
        <header>
          <div>
            <p className="panel-label">PERMISSIONLESS ARCHIVE UPLINK</p>
            <h2 id="publish-title">Publish an immutable work</h2>
          </div>
          <button className="close-button" onClick={onClose} disabled={publishing} aria-label="Close publisher">
            ×
          </button>
        </header>

        <form onSubmit={(event) => void submit(event)}>
          <fieldset className="signer-selector" disabled={publishing}>
            <legend>Transaction signer</legend>
            <div>
              <label className={signerMode === "keplr" ? "selected" : ""}>
                <input
                  type="radio"
                  name="signer-mode"
                  checked={signerMode === "keplr"}
                  onChange={() => setSignerMode("keplr")}
                />
                <strong>Keplr wallet</strong>
                <span>Recommended for normal use</span>
              </label>
              <label className={signerMode === "mnemonic" ? "selected" : ""}>
                <input
                  type="radio"
                  name="signer-mode"
                  checked={signerMode === "mnemonic"}
                  onChange={() => setSignerMode("mnemonic")}
                />
                <strong>Temporary mnemonic</strong>
                <span>Disposable test wallets only</span>
              </label>
            </div>
          </fieldset>

          {signerMode === "mnemonic" && (
            <div className="mnemonic-entry">
              <label htmlFor="temporary-mnemonic">Temporary test-wallet mnemonic</label>
              <input
                id="temporary-mnemonic"
                type="password"
                value={mnemonic}
                onChange={(event) => setMnemonic(event.target.value)}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                disabled={publishing}
              />
              <p>
                Held in memory only and cleared after signer creation. Plain LAN HTTP can still be
                modified in transit; never use a valuable wallet here.
              </p>
            </div>
          )}

          <div className="file-drop">
            <input
              id="publication-file"
              type="file"
              multiple
              onChange={(event) => selectFiles(Array.from(event.target.files ?? []))}
              disabled={publishing}
            />
            <label htmlFor="publication-file">
              <strong>
                {bundleFiles.length > 1
                  ? `${bundleFiles.length} ordered files selected`
                  : file
                    ? file.name
                    : "Choose one or multiple document files"}
              </strong>
              <span>
                {file
                  ? `${file.size.toLocaleString()} bytes · ≈ ${formatEstimatedLunc(file.size)} LUNC · ${file.type || "unknown format"}`
                  : "TXT, Markdown, PDF, images, scanned pages, or other files"}
              </span>
            </label>
          </div>
          {file && (
            <section className="publication-cost-preview">
              <div>
                <span>Estimated total network cost</span>
                <strong>≈ {formatEstimatedLunc(file.size)} LUNC</strong>
              </div>
              <dl>
                <div><dt>Stored output</dt><dd>{file.size.toLocaleString()} B</dd></div>
                <div><dt>Expected signatures</dt><dd>{estimateTransactionCount(file.size)}</dd></div>
                <div><dt>Trust record</dt><dd>Included</dd></div>
              </dl>
              <p>Estimate includes manifest, storage, finalization, labels, and publisher self-endorsement. Deduplication, resume state, simulation, and RPC gas adjustment can change the signed amount.</p>
            </section>
          )}

          {bundleFiles.length > 1 && (
            <section className="bundle-builder">
              <div className="bundle-heading">
                <div>
                  <p className="panel-label">MULTI-FILE ENTRY · PAGE ORDER</p>
                  <h3>{bundleFiles.length} files in one catalog work</h3>
                </div>
                <span>
                  {bundleFiles.reduce((total, item) => total + item.size, 0).toLocaleString()} payload bytes · ≈ {file ? formatEstimatedLunc(file.size) : "0"} LUNC
                </span>
              </div>
              <ol>
                {bundleFiles.map((item, index) => (
                  <li key={`${item.name}-${item.size}-${index}`}>
                    <span className="bundle-position">{String(index + 1).padStart(3, "0")}</span>
                    <span className="bundle-file-copy">
                      <strong>{item.name}</strong>
                      <small>{inferMediaType(item)} · {item.size.toLocaleString()} B</small>
                    </span>
                    <span className="bundle-controls">
                      <button type="button" onClick={() => moveBundleFile(index, -1)} disabled={publishing || processingImage || index === 0} aria-label={`Move ${item.name} up`}>↑</button>
                      <button type="button" onClick={() => moveBundleFile(index, 1)} disabled={publishing || processingImage || index === bundleFiles.length - 1} aria-label={`Move ${item.name} down`}>↓</button>
                      <button type="button" onClick={() => removeBundleFile(index)} disabled={publishing || processingImage} aria-label={`Remove ${item.name}`}>×</button>
                    </span>
                  </li>
                ))}
              </ol>
              <p>Files are naturally sorted by filename on selection. Use the arrows to establish immutable reading order.</p>
              <div className="bundle-optimizer">
                <div className="optimizer-heading">
                  <div>
                    <p className="panel-label">BATCH IMAGE COMPRESSION</p>
                    <h3>Compress all eligible pages locally</h3>
                  </div>
                  <div className="mode-switch">
                    <button type="button" className={!bundleOptimization ? "active" : ""} onClick={() => void restoreBundleOriginals()} disabled={publishing || processingImage || !bundleOptimization}>Originals</button>
                    <button type="button" className={bundleOptimization ? "active" : ""} onClick={() => void optimizeBundleImages()} disabled={publishing || processingImage}>Compressed</button>
                  </div>
                </div>
                <div className="optimization-controls">
                  <div className="compression-presets">
                    <span>Presets</span>
                    <button type="button" onClick={() => applyCompressionPreset("balanced")} disabled={publishing || processingImage}>Balanced</button>
                    <button type="button" onClick={() => applyCompressionPreset("compact")} disabled={publishing || processingImage}>Compact</button>
                    <button type="button" onClick={() => applyCompressionPreset("extreme")} disabled={publishing || processingImage}>Extreme</button>
                  </div>
                  <label>Output format
                    <select value={outputFormat} onChange={(event) => setOutputFormat(event.target.value as "image/jpeg" | "image/webp")} disabled={publishing || processingImage}>
                      <option value="image/webp">WebP</option>
                      <option value="image/jpeg">JPEG</option>
                    </select>
                  </label>
                  <label>Maximum dimension
                    <select value={maxDimension} onChange={(event) => setMaxDimension(event.target.value)} disabled={publishing || processingImage}>
                      <option value="original">Keep resolution</option>
                      <option value="4096">4096 px</option>
                      <option value="2560">2560 px</option>
                      <option value="2048">2048 px</option>
                      <option value="1600">1600 px</option>
                      <option value="1280">1280 px</option>
                      <option value="1024">1024 px</option>
                      <option value="800">800 px</option>
                      <option value="640">640 px</option>
                      <option value="480">480 px</option>
                      <option value="320">320 px</option>
                    </select>
                  </label>
                  <label>Quality: {quality}%
                    <input type="range" min="5" max="100" step="1" value={quality} onChange={(event) => setQuality(Number(event.target.value))} disabled={publishing || processingImage} />
                  </label>
                  <button type="button" className="optimize-button" onClick={() => void optimizeBundleImages()} disabled={publishing || processingImage}>
                    {processingImage ? "Compressing pages…" : "Compress bundle images"}
                  </button>
                </div>
                <div className="bundle-size-comparison">
                  <span>Original files: {bundleSourceFiles.reduce((total, item) => total + item.size, 0).toLocaleString()} B</span>
                  <strong>Current files: {bundleFiles.reduce((total, item) => total + item.size, 0).toLocaleString()} B</strong>
                  <small>{bundleFiles.filter((entry, index) => entry !== bundleSourceFiles[index]).length} compressed derivative(s) selected</small>
                </div>
              </div>
            </section>
          )}

          {originalFile && OPTIMIZABLE_IMAGE_TYPES.has(inferMediaType(originalFile)) && (
            <section className="image-optimizer">
              <div className="optimizer-heading">
                <div>
                  <p className="panel-label">PRE-PUBLICATION IMAGE LAB</p>
                  <h3>Original or optimized derivative</h3>
                </div>
                <div className="mode-switch">
                  <button type="button" className={imageMode === "original" ? "active" : ""} onClick={useOriginal} disabled={publishing}>Original bytes</button>
                  <button type="button" className={imageMode === "optimized" ? "active" : ""} onClick={useOptimized} disabled={publishing || processingImage}>Optimized</button>
                </div>
              </div>

              <div className="optimization-controls">
                <div className="compression-presets">
                  <span>Presets</span>
                  <button type="button" onClick={() => applyCompressionPreset("balanced")} disabled={publishing || processingImage}>Balanced</button>
                  <button type="button" onClick={() => applyCompressionPreset("compact")} disabled={publishing || processingImage}>Compact</button>
                  <button type="button" onClick={() => applyCompressionPreset("extreme")} disabled={publishing || processingImage}>Extreme</button>
                </div>
                <label>Output format
                  <select value={outputFormat} onChange={(event) => setOutputFormat(event.target.value as "image/jpeg" | "image/webp")} disabled={publishing || processingImage}>
                    <option value="image/webp">WebP</option>
                    <option value="image/jpeg">JPEG</option>
                  </select>
                </label>
                <label>Maximum dimension
                  <select value={maxDimension} onChange={(event) => setMaxDimension(event.target.value)} disabled={publishing || processingImage}>
                    <option value="original">Keep resolution</option>
                    <option value="4096">4096 px</option>
                    <option value="2560">2560 px</option>
                    <option value="2048">2048 px</option>
                    <option value="1600">1600 px</option>
                    <option value="1280">1280 px</option>
                    <option value="1024">1024 px</option>
                    <option value="800">800 px</option>
                    <option value="640">640 px</option>
                    <option value="480">480 px</option>
                    <option value="320">320 px</option>
                  </select>
                </label>
                <label>Quality: {quality}%
                  <input type="range" min="5" max="100" step="1" value={quality} onChange={(event) => setQuality(Number(event.target.value))} disabled={publishing || processingImage} />
                </label>
                <button type="button" className="optimize-button" onClick={() => void optimizeImage()} disabled={publishing || processingImage}>
                  {processingImage ? "Processing…" : "Generate comparison"}
                </button>
              </div>

              <div className="comparison-grid">
                <figure>
                  <figcaption><span>Before · original</span><strong>{originalFile.size.toLocaleString()} B</strong></figcaption>
                  {originalPreviewUrl && <img src={originalPreviewUrl} alt="Original file preview" />}
                  <small>{originalDimensions ? `${originalDimensions[0]} × ${originalDimensions[1]} px` : "Dimensions unavailable"}</small>
                </figure>
                <figure className={imageMode === "optimized" ? "selected-output" : ""}>
                  <figcaption><span>After · publication output</span><strong>{(file?.size ?? 0).toLocaleString()} B</strong></figcaption>
                  {(processedPreviewUrl || originalPreviewUrl) && <img src={processedPreviewUrl || originalPreviewUrl || ""} alt="Publication output preview" />}
                  <small>{processedDimensions ? `${processedDimensions[0]} × ${processedDimensions[1]} px` : "Generate an optimized preview"}</small>
                </figure>
              </div>
              {file && originalFile.size > 0 && (
                <div className="size-comparison">
                  <span style={{ width: `${Math.min(100, (file.size / originalFile.size) * 100)}%` }} />
                  <strong>{file === originalFile ? "100% of original size" : `${Math.round((file.size / originalFile.size) * 100)}% of original size`}</strong>
                </div>
              )}
            </section>
          )}

          {originalFile && inferMediaType(originalFile) === "application/pdf" && (
            <section className="image-optimizer pdf-optimizer">
              <div className="optimizer-heading">
                <div>
                  <p className="panel-label">PRE-PUBLICATION PDF LAB</p>
                  <h3>Original or compressed PDF derivative</h3>
                </div>
                <div className="mode-switch">
                  <button type="button" className={imageMode === "original" ? "active" : ""} onClick={useOriginal} disabled={publishing}>Original PDF</button>
                  <button
                    type="button"
                    className={imageMode === "optimized" ? "active" : ""}
                    onClick={optimizedFile ? useOptimized : () => void optimizeSelectedPdf()}
                    disabled={publishing || processingImage}
                  >
                    Optimized
                  </button>
                </div>
              </div>
              <div className="pdf-mode-description">
                <label>
                  <input type="radio" checked={pdfMode === "structural"} onChange={() => setPdfMode("structural")} disabled={publishing || processingImage} />
                  <span><strong>Structural</strong>Preserve text and vectors; usually modest savings.</span>
                </label>
                <label>
                  <input type="radio" checked={pdfMode === "raster"} onChange={() => setPdfMode("raster")} disabled={publishing || processingImage} />
                  <span><strong>Rasterized scan</strong>Large savings for scans; removes searchable text and links.</span>
                </label>
              </div>
              <div className="optimization-controls pdf-controls">
                {pdfMode === "raster" && (
                  <>
                    <label>Page resolution
                      <select value={pdfDpi} onChange={(event) => setPdfDpi(Number(event.target.value))} disabled={publishing || processingImage}>
                        <option value="96">96 DPI</option>
                        <option value="120">120 DPI</option>
                        <option value="150">150 DPI</option>
                        <option value="200">200 DPI</option>
                      </select>
                    </label>
                    <label>JPEG quality: {pdfQuality}%
                      <input type="range" min="40" max="95" value={pdfQuality} onChange={(event) => setPdfQuality(Number(event.target.value))} disabled={publishing || processingImage} />
                    </label>
                  </>
                )}
                <button type="button" className="optimize-button" onClick={() => void optimizeSelectedPdf()} disabled={publishing || processingImage}>
                  {processingImage ? "Processing pages…" : "Generate PDF comparison"}
                </button>
              </div>
              <div className="comparison-grid">
                <figure>
                  <figcaption><span>Before · original PDF</span><strong>{originalFile.size.toLocaleString()} B</strong></figcaption>
                  {pdfPageCount && originalPreviewUrl ? <img src={originalPreviewUrl} alt="Original PDF first page" /> : <div className="preview-placeholder">Generate a comparison to render page 1</div>}
                  <small>{pdfPageCount ? `${pdfPageCount} pages` : "Page count pending"}</small>
                </figure>
                <figure className={imageMode === "optimized" ? "selected-output" : ""}>
                  <figcaption><span>After · publication PDF</span><strong>{(file?.size ?? 0).toLocaleString()} B</strong></figcaption>
                  {processedPreviewUrl ? <img src={processedPreviewUrl} alt="Optimized PDF first page" /> : <div className="preview-placeholder">No derivative generated</div>}
                  <small>{pdfSettings ? `${pdfSettings.pageCount} pages · ${pdfSettings.mode}` : "Choose a compression mode"}</small>
                </figure>
              </div>
              {file && originalFile.size > 0 && (
                <div className="size-comparison">
                  <span style={{ width: `${Math.min(100, (file.size / originalFile.size) * 100)}%` }} />
                  <strong>{file === originalFile ? "100% of original size" : `${Math.round((file.size / originalFile.size) * 100)}% of original size`}</strong>
                </div>
              )}
            </section>
          )}

          <section className="publication-labels">
            <div className="bundle-heading">
              <div>
                <p className="panel-label">MANDATORY CONTENT CLASSIFICATION</p>
                <h3>Publisher-declared labels</h3>
              </div>
              <span>{publicationLabels.length} selected</span>
            </div>
            <div className="label-options">
              {STANDARD_PUBLICATION_LABELS.map((label) => (
                <label key={label} className={contentLabels.includes(label) ? "selected" : ""}>
                  <input
                    type="checkbox"
                    checked={contentLabels.includes(label)}
                    onChange={() => toggleContentLabel(label)}
                    disabled={publishing}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
            <label className="custom-label-entry">
              Additional labels, comma separated
              <input
                value={customLabels}
                onChange={(event) => {
                  setCustomLabels(event.target.value);
                  setLabelsConfirmed(false);
                }}
                placeholder="medical, disturbing-imagery"
                disabled={publishing}
              />
            </label>
            <label className="authorization-check label-confirmation">
              <input
                type="checkbox"
                checked={labelsConfirmed}
                onChange={(event) => setLabelsConfirmed(event.target.checked)}
                disabled={publishing}
              />
              <span>I reviewed this work and confirm these labels, including an intentionally empty selection when none apply.</span>
            </label>
          </section>

          <div className="publish-fields">
            <label>Title *<input value={title} onChange={(event) => setTitle(event.target.value)} disabled={publishing} /></label>
            <label>Authors, comma separated<input value={authors} onChange={(event) => setAuthors(event.target.value)} disabled={publishing} /></label>
            <label>Language<input value={language} onChange={(event) => setLanguage(event.target.value)} placeholder="fr, en, ar…" disabled={publishing} /></label>
            <label>Publication or snapshot date<input value={publicationDate} onChange={(event) => setPublicationDate(event.target.value)} disabled={publishing} /></label>
            <label>Topics, comma separated<input value={topics} onChange={(event) => setTopics(event.target.value)} disabled={publishing} /></label>
            <label>Source or citation<input value={source} onChange={(event) => setSource(event.target.value)} disabled={publishing} /></label>
            <label className="wide-field">Description<textarea value={description} onChange={(event) => setDescription(event.target.value)} disabled={publishing} /></label>
            <label className="wide-field">Format disclosures, comma separated<input value={disclosures} onChange={(event) => setDisclosures(event.target.value)} placeholder="Website snapshot, OCR, excerpt…" disabled={publishing} /></label>
          </div>

          <div className="publish-status">
            <div><span style={{ width: `${progress}%` }} /></div>
            <p>{status}</p>
            {transactionHashes.length > 0 && (
              <details>
                <summary>{transactionHashes.length} confirmed transaction(s)</summary>
                {transactionHashes.map((hash) => <code key={hash}>{hash}</code>)}
              </details>
            )}
          </div>

          <div className="publish-actions">
            <p>
              {signerMode === "keplr"
                ? "Keplr displays gas fees before every signature. File hashing and metadata preparation stay in this browser."
                : "The disposable wallet signs in memory. Network fees are estimated automatically and transactions broadcast directly to Columbus-5."}
            </p>
            <button className="publish-submit" type="submit" disabled={publishing || processingImage || !file || !labelsConfirmed}>
              {publishing ? "Publishing…" : "Connect wallet & publish"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
