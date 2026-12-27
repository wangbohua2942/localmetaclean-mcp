import type {
  CleanOptions,
  ContainerNode,
  InspectionReport,
  MetadataEntry,
  SupportedFormat,
} from "./types.js";

const CONTAINER_BOXES = new Set([
  "moov",
  "trak",
  "mdia",
  "minf",
  "stbl",
  "edts",
  "dinf",
]);

const FULL_STRIP_BOXES = new Set(["udta", "meta", "uuid", "free", "skip", "wide"]);

const GPS_ATOM_NAMES = new Set(["\u00A9xyz", "loci", "gps ", "GPS "]);

const MAC_EPOCH_OFFSET_SEC = 2082844800; // Seconds between 1904-01-01 and 1970-01-01

interface TopBox {
  type: string;
  offset: number;
  size: number;
  headerSize: number;
}

function u32be(val: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0, false);
  return b;
}

function ascii(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

function concatUint8(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  return concatUint8([u32be(8 + payload.byteLength), ascii(type), payload]);
}

function formatMacTimestamp(macSec: number): string | null {
  if (!macSec || macSec <= 0) return null;
  const unixMs = (macSec - MAC_EPOCH_OFFSET_SEC) * 1000;
  if (unixMs < Date.UTC(1980, 0, 1) || unixMs > Date.UTC(2100, 0, 1)) return null;
  return new Date(unixMs).toISOString().replace("T", " ").replace(".000Z", " UTC");
}

function extractReadableText(bytes: Uint8Array): string {
  // Decode printable ASCII/UTF-8 text cleanly without binary garbage
  const raw = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const cleaned = raw.replace(/[^\x20-\x7E\u00A0-\u00FF]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.slice(0, 120);
}

function formatIso6709(raw: string): string {
  const match = raw.match(/([+-]\d{2,3}\.\d+)([+-]\d{2,3}\.\d+)/);
  if (!match) return raw;
  const lat = Number.parseFloat(match[1]);
  const lon = Number.parseFloat(match[2]);
  if (Number.isNaN(lat) || Number.isNaN(lon)) return raw;
  const latDir = lat >= 0 ? "N" : "S";
  const lonDir = lon >= 0 ? "E" : "W";
  return `${Math.abs(lat).toFixed(4)}° ${latDir}, ${Math.abs(lon).toFixed(4)}° ${lonDir}`;
}

/**
 * Scan top-level MP4/MOV boxes using Blob.slice() so multi-hundred-MB mdat payloads
 * are never loaded into JS RAM.
 */
async function scanTopLevelBoxes(blob: Blob): Promise<TopBox[]> {
  const boxes: TopBox[] = [];
  let offset = 0;
  const total = blob.size;

  while (offset + 8 <= total) {
    const headBuf = await blob.slice(offset, Math.min(offset + 16, total)).arrayBuffer();
    const head = new Uint8Array(headBuf);
    const dv = new DataView(head.buffer);
    let size = dv.getUint32(0, false);
    const type = readFourCC(head, 4);
    let headerSize = 8;

    if (size === 1) {
      if (head.byteLength < 16) break;
      size = Number(dv.getBigUint64(8, false));
      headerSize = 16;
    } else if (size === 0) {
      size = total - offset;
    }

    if (size < headerSize || offset + size > total) break;
    boxes.push({ type, offset, size, headerSize });
    offset += size;
  }
  return boxes;
}

function shouldStripBox(type: string, options: CleanOptions, isTopLevel: boolean): boolean {
  if (options.stripGps && options.stripDeviceAndAuthor && options.stripTimestampsAndAi) {
    return FULL_STRIP_BOXES.has(type);
  }
  if (type === "uuid") return options.stripTimestampsAndAi;
  if (GPS_ATOM_NAMES.has(type)) return options.stripGps;
  if (type === "udta" || type === "meta") {
    return options.stripDeviceAndAuthor || (isTopLevel && options.stripTimestampsAndAi);
  }
  if (type === "free" || type === "skip" || type === "wide") {
    return options.stripDeviceAndAuthor;
  }
  return false;
}

function parseLociGps(payload: Uint8Array): string | null {
  // 3GPP loci box: version(1)+flags(3)+lang(2)+name(cstr)+role(1)+lon(int32 16.16)+lat(int32 16.16)+alt(int32 16.16)
  if (payload.byteLength < 20) return null;
  let idx = 6;
  while (idx < payload.byteLength && payload[idx] !== 0) idx++;
  idx += 2; // skip null terminator + role byte
  if (idx + 8 > payload.byteLength) return null;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const lon = dv.getInt32(idx, false) / 65536;
  const lat = dv.getInt32(idx + 4, false) / 65536;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) return null;
  const latDir = lat >= 0 ? "N" : "S";
  const lonDir = lon >= 0 ? "E" : "W";
  return `${Math.abs(lat).toFixed(4)}° ${latDir}, ${Math.abs(lon).toFixed(4)}° ${lonDir}`;
}

function parseQuickTimeMetaKeysIlst(
  bytes: Uint8Array,
  start: number,
  end: number,
  parentPath: string,
  options: CleanOptions,
  entries: MetadataEntry[],
): boolean {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let cursor = start;
  // ISO/QuickTime `meta` may start with 4-byte version/flags
  if (start + 12 <= end) {
    const t0 = readFourCC(bytes, start + 4);
    const t4 = readFourCC(bytes, start + 8);
    if (!/^[a-zA-Z0-9\u00A9 ]{4}$/.test(t0) && /^[a-zA-Z0-9\u00A9 ]{4}$/.test(t4)) {
      cursor = start + 4;
    }
  }

  const keyNames: string[] = [];
  let ilstRange: [number, number] | null = null;
  let scan = cursor;
  while (scan + 8 <= end) {
    const sz = dv.getUint32(scan, false);
    const tp = readFourCC(bytes, scan + 4);
    if (sz < 8 || scan + sz > end) break;
    if (tp === "keys" && scan + 16 <= end) {
      const entryCount = dv.getUint32(scan + 12, false);
      let kPos = scan + 16;
      for (let i = 0; i < entryCount && kPos + 8 <= scan + sz; i++) {
        const kSize = dv.getUint32(kPos, false);
        if (kSize < 8 || kPos + kSize > scan + sz) break;
        const name = extractReadableText(bytes.subarray(kPos + 8, kPos + kSize));
        keyNames.push(name);
        kPos += kSize;
      }
    } else if (tp === "ilst") {
      ilstRange = [scan + 8, scan + sz];
    }
    scan += sz;
  }

  if (!ilstRange) return false;

  let foundAny = false;
  let iPos = ilstRange[0];
  while (iPos + 8 <= ilstRange[1]) {
    const itemSize = dv.getUint32(iPos, false);
    if (itemSize < 8 || iPos + itemSize > ilstRange[1]) break;
    const rawKey = dv.getUint32(iPos + 4, false);
    const fourccKey = readFourCC(bytes, iPos + 4);
    const keyName =
      rawKey >= 1 && rawKey <= keyNames.length
        ? keyNames[rawKey - 1]
        : fourccKey;

    // Extract `data` sub-box inside ilst item (skip 8-byte data header + 8-byte type/locale)
    let valText = "";
    let dPos = iPos + 8;
    while (dPos + 16 <= iPos + itemSize) {
      const dSize = dv.getUint32(dPos, false);
      const dType = readFourCC(bytes, dPos + 4);
      if (dSize < 16 || dPos + dSize > iPos + itemSize) break;
      if (dType === "data") {
        valText = extractReadableText(bytes.subarray(dPos + 16, dPos + dSize));
        break;
      }
      dPos += dSize;
    }

    if (valText) {
      foundAny = true;
      const lowerKey = keyName.toLowerCase();
      if (lowerKey.includes("location") || lowerKey.includes("gps") || keyName === "\u00A9xyz") {
        entries.push({
          id: `mp4-qt-gps-${iPos}`,
          label: "GPS Location",
          atomPath: `${parentPath}.${keyName}`,
          value: formatIso6709(valText),
          category: "gps",
          risk: "high",
          willStrip: options.stripGps,
          actionPreview: options.stripGps ? "Removed (0 B)" : "Kept",
        });
      } else if (
        lowerKey.includes("make") ||
        lowerKey.includes("model") ||
        lowerKey.includes("software") ||
        lowerKey.includes("encoder") ||
        keyName === "\u00A9too" ||
        keyName === "\u00A9swr"
      ) {
        const isDevice = lowerKey.includes("make") || lowerKey.includes("model") || /iPhone|Apple|Samsung|Pixel/i.test(valText);
        entries.push({
          id: `mp4-qt-dev-${iPos}`,
          label: isDevice ? "Device & Camera" : "Encoder / Software",
          atomPath: `${parentPath}.${keyName}`,
          value: valText,
          category: "device",
          risk: isDevice ? "high" : "medium",
          willStrip: options.stripDeviceAndAuthor,
          actionPreview: options.stripDeviceAndAuthor ? "Removed" : "Kept",
        });
      } else if (lowerKey.includes("creation") || lowerKey.includes("date")) {
        entries.push({
          id: `mp4-qt-date-${iPos}`,
          label: "Metadata Timestamp",
          atomPath: `${parentPath}.${keyName}`,
          value: valText,
          category: "timestamp",
          risk: "medium",
          willStrip: options.stripTimestampsAndAi,
          actionPreview: options.stripTimestampsAndAi ? "Removed" : "Kept",
        });
      } else {
        entries.push({
          id: `mp4-qt-tag-${iPos}`,
          label: `Tag: ${keyName}`,
          atomPath: `${parentPath}.${keyName}`,
          value: valText,
          category: "author",
          risk: "medium",
          willStrip: options.stripDeviceAndAuthor,
          actionPreview: options.stripDeviceAndAuthor ? "Removed" : "Kept",
        });
      }
    }
    iPos += itemSize;
  }

  return foundAny;
}

function inspectUdtaOrMetaPayload(
  bytes: Uint8Array,
  start: number,
  end: number,
  parentPath: string,
  options: CleanOptions,
  entries: MetadataEntry[],
): void {
  // First try structured QuickTime `meta` (`keys` + `ilst`) parsing when inside `meta`
  if (parentPath.endsWith(".meta")) {
    if (parseQuickTimeMetaKeysIlst(bytes, start, end, parentPath, options, entries)) {
      return;
    }
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let cursor = start;
  let parsedNested = false;

  if (parentPath.endsWith(".meta") && start + 12 <= end) {
    const maybeFirstType = readFourCC(bytes, start + 4);
    const maybeVersionedType = readFourCC(bytes, start + 8);
    if (!/^[a-zA-Z0-9\u00A9 ]{4}$/.test(maybeFirstType) && /^[a-zA-Z0-9\u00A9 ]{4}$/.test(maybeVersionedType)) {
      cursor = start + 4;
    }
  }

  while (cursor + 8 <= end) {
    const size = dv.getUint32(cursor, false);
    const type = readFourCC(bytes, cursor + 4);
    if (size < 8 || cursor + size > end) break;
    parsedNested = true;
    const payload = bytes.subarray(cursor + 8, cursor + size);
    const text = extractReadableText(payload);

    if (type === "meta" || type === "ilst" || type === "keys") {
      inspectUdtaOrMetaPayload(bytes, cursor + 8, cursor + size, `${parentPath}.${type}`, options, entries);
    } else if (type === "loci") {
      const lociGps = parseLociGps(payload);
      entries.push({
        id: `mp4-loci-${cursor}`,
        label: "GPS Location (3GPP)",
        atomPath: `${parentPath}.loci`,
        value: lociGps || "Embedded 3GPP GPS atom",
        category: "gps",
        risk: "high",
        willStrip: options.stripGps,
        actionPreview: options.stripGps ? "Removed (0 B)" : "Kept",
      });
    } else if (GPS_ATOM_NAMES.has(type) || /ISO6709|location/i.test(text)) {
      entries.push({
        id: `mp4-gps-${cursor}`,
        label: "GPS Location",
        atomPath: `${parentPath}.${type}`,
        value: formatIso6709(text || "Embedded GPS atom"),
        category: "gps",
        risk: "high",
        willStrip: options.stripGps,
        actionPreview: options.stripGps ? "Removed (0 B)" : "Kept",
      });
    } else if (type === "\u00A9too" || type === "\u00A9swr" || /Lavf|QuickTime|Premiere|CapCut|DaVinci|Apple|iPhone|Samsung/i.test(text)) {
      const isDevice = /iPhone|Apple|Samsung|Pixel|Android|Sony|Canon|GoPro|DJI/i.test(text);
      entries.push({
        id: `mp4-dev-${cursor}`,
        label: isDevice ? "Device & OS" : "Encoder / Software",
        atomPath: `${parentPath}.${type}`,
        value: text || `${type} (${size} B)`,
        category: "device",
        risk: isDevice ? "high" : "medium",
        willStrip: options.stripDeviceAndAuthor,
        actionPreview: options.stripDeviceAndAuthor ? "Removed" : "Kept",
      });
    } else if (/c2pa|xmp|firefly|midjourney|sora|runway|ai/i.test(text)) {
      entries.push({
        id: `mp4-ai-${cursor}`,
        label: "AI / XMP Provenance",
        atomPath: `${parentPath}.${type}`,
        value: text,
        category: "ai",
        risk: "medium",
        willStrip: options.stripTimestampsAndAi,
        actionPreview: options.stripTimestampsAndAi ? "Stripped" : "Kept",
      });
    } else if (text.length >= 3) {
      entries.push({
        id: `mp4-tag-${cursor}`,
        label: "User Metadata Tag",
        atomPath: `${parentPath}.${type}`,
        value: text,
        category: "author",
        risk: "medium",
        willStrip: options.stripDeviceAndAuthor,
        actionPreview: options.stripDeviceAndAuthor ? "Removed" : "Kept",
      });
    }
    cursor += size;
  }

  if (!parsedNested && end > start) {
    const fallbackText = extractReadableText(bytes.subarray(start, end));
    if (fallbackText.length >= 3) {
      entries.push({
        id: `mp4-raw-${start}`,
        label: "Container Metadata",
        atomPath: parentPath,
        value: fallbackText,
        category: "device",
        risk: "medium",
        willStrip: options.stripDeviceAndAuthor,
        actionPreview: options.stripDeviceAndAuthor ? "Removed" : "Kept",
      });
    }
  }
}

function walkMoovInspect(
  bytes: Uint8Array,
  start: number,
  end: number,
  pathPrefix: string,
  options: CleanOptions,
  entries: MetadataEntry[],
  counters: { stcoEntries: number; estimatedBytes: number; timestampSeen: boolean },
): ContainerNode[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nodes: ContainerNode[] = [];
  let offset = start;

  while (offset + 8 <= end) {
    let size = dv.getUint32(offset, false);
    const type = readFourCC(bytes, offset + 4);
    let headerSize = 8;
    if (size === 1 && offset + 16 <= end) {
      size = Number(dv.getBigUint64(offset + 8, false));
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < headerSize || offset + size > end) break;

    const fullPath = `${pathPrefix}.${type}`;

    if (type === "udta" || type === "meta") {
      const strip = shouldStripBox(type, options, false);
      if (strip) counters.estimatedBytes += size;
      inspectUdtaOrMetaPayload(bytes, offset + headerSize, offset + size, fullPath, options, entries);
      nodes.push({
        type,
        offset,
        size,
        status: strip ? "stripped" : "kept",
        note: strip ? "Metadata container removed" : "Metadata container preserved",
      });
    } else if (type === "uuid") {
      const payloadText = extractReadableText(bytes.subarray(offset + headerSize + 16, offset + size));
      const strip = shouldStripBox("uuid", options, false);
      if (strip) counters.estimatedBytes += size;
      entries.push({
        id: `mp4-uuid-${offset}`,
        label: /c2pa|xmp/i.test(payloadText) ? "AI / XMP Provenance" : "UUID Extended Metadata",
        atomPath: fullPath,
        value: payloadText || `UUID block (${size} B)`,
        category: "ai",
        risk: "medium",
        willStrip: strip,
        actionPreview: strip ? "Stripped (uuid)" : "Kept",
      });
      nodes.push({
        type,
        offset,
        size,
        status: strip ? "stripped" : "kept",
        note: "XMP / C2PA / vendor UUID payload",
      });
    } else if (type === "mvhd" || type === "tkhd" || type === "mdhd") {
      const version = bytes[offset + headerSize];
      const base = offset + headerSize;
      const cTime =
        version === 1 && base + 20 <= end
          ? Number(dv.getBigUint64(base + 4, false))
          : base + 12 <= end
            ? dv.getUint32(base + 4, false)
            : 0;
      const formatted = formatMacTimestamp(cTime);
      if (formatted && !counters.timestampSeen) {
        counters.timestampSeen = true;
        entries.push({
          id: `mp4-time-${offset}`,
          label: "Creation Timestamp",
          atomPath: "moov.mvhd / tkhd / mdhd",
          value: formatted,
          category: "timestamp",
          risk: "medium",
          willStrip: options.stripTimestampsAndAi,
          actionPreview: options.stripTimestampsAndAi ? "Zeroed" : "Kept",
        });
      }
      nodes.push({
        type,
        offset,
        size,
        status: formatted && options.stripTimestampsAndAi ? "modified" : "kept",
        note: formatted ? `Created ${formatted}` : "Zeroed / clean header",
      });
    } else if (type === "stco" || type === "co64") {
      if (offset + headerSize + 8 <= end) {
        const count = dv.getUint32(offset + headerSize + 4, false);
        counters.stcoEntries += count;
      }
      nodes.push({
        type,
        offset,
        size,
        status: "modified",
        note: "Chunk offsets re-indexed automatically",
      });
    } else if (CONTAINER_BOXES.has(type)) {
      const children = walkMoovInspect(
        bytes,
        offset + headerSize,
        offset + size,
        fullPath,
        options,
        entries,
        counters,
      );
      nodes.push({ type, offset, size, status: "kept", children });
    } else {
      nodes.push({ type, offset, size, status: "kept" });
    }
    offset += size;
  }
  return nodes;
}

export async function inspectMp4Blob(
  blob: Blob,
  fileName: string,
  format: SupportedFormat,
  options: CleanOptions,
): Promise<InspectionReport> {
  const t0 = performance.now();
  const topBoxes = await scanTopLevelBoxes(blob);
  const entries: MetadataEntry[] = [];
  const tree: ContainerNode[] = [];
  const counters = { stcoEntries: 0, estimatedBytes: 0, timestampSeen: false };
  let mdatSize = 0;

  for (const box of topBoxes) {
    if (box.type === "moov") {
      const moovBytes = new Uint8Array(await blob.slice(box.offset, box.offset + box.size).arrayBuffer());
      const children = walkMoovInspect(
        moovBytes,
        box.headerSize,
        moovBytes.byteLength,
        "moov",
        options,
        entries,
        counters,
      );
      tree.push({ type: "moov", offset: box.offset, size: box.size, status: "modified", children });
    } else if (box.type === "uuid" || box.type === "meta" || box.type === "udta") {
      const strip = shouldStripBox(box.type, options, true);
      if (strip) counters.estimatedBytes += box.size;
      const sampleLen = Math.min(box.size, 64 * 1024);
      const raw = new Uint8Array(await blob.slice(box.offset + box.headerSize, box.offset + sampleLen).arrayBuffer());
      const text = extractReadableText(box.type === "uuid" ? raw.subarray(16) : raw);
      entries.push({
        id: `mp4-top-${box.offset}`,
        label: box.type === "uuid" ? "AI / C2PA / XMP Block" : "Top-Level Metadata",
        atomPath: box.type === "uuid" ? "uuid.c2pa / XMP" : box.type,
        value: text || `${box.type} (${box.size} B)`,
        category: box.type === "uuid" ? "ai" : "device",
        risk: "medium",
        willStrip: strip,
        actionPreview: strip ? `Stripped (${box.type})` : "Kept",
      });
      tree.push({
        type: box.type,
        offset: box.offset,
        size: box.size,
        status: strip ? "stripped" : "kept",
        note: text.slice(0, 60) || "Top-level metadata box",
      });
    } else if (box.type === "mdat") {
      mdatSize += box.size;
      tree.push({
        type: "mdat",
        offset: box.offset,
        size: box.size,
        status: "kept",
        note: "Compressed video/audio payload (untouched, zero re-encoding)",
      });
    } else {
      const strip = shouldStripBox(box.type, options, true);
      if (strip) counters.estimatedBytes += box.size;
      tree.push({
        type: box.type,
        offset: box.offset,
        size: box.size,
        status: strip ? "stripped" : "kept",
      });
    }
  }

  if (counters.stcoEntries > 0) {
    entries.push({
      id: "mp4-stco-info",
      label: "Chunk Offset Table",
      atomPath: "stco / co64",
      value: `${counters.stcoEntries.toLocaleString()} chunk offsets`,
      category: "stream",
      risk: "safe",
      willStrip: false,
      actionPreview: "Re-indexed",
    });
  }

  if (mdatSize > 0) {
    const mb = (mdatSize / (1024 * 1024)).toFixed(mdatSize > 1024 * 1024 ? 1 : 2);
    entries.push({
      id: "mp4-mdat-info",
      label: "Video & Audio Stream",
      atomPath: "mdat (compressed payload)",
      value: `${mb} MB media stream`,
      category: "stream",
      risk: "safe",
      willStrip: false,
      actionPreview: "Untouched (Lossless)",
    });
  }

  const sensitiveEntries = entries.filter((e) => e.risk === "high" || e.risk === "medium");
  const cleanableEntries = sensitiveEntries.filter((e) => e.willStrip);

  return {
    fileName,
    fileSize: blob.size,
    mimeType: format === "mov" ? "video/quicktime" : "video/mp4",
    format,
    formatLabel: format === "mov" ? "MOV / QuickTime" : "MP4 / ISO BMFF",
    category: "video",
    entries,
    containerTree: tree,
    sensitiveCount: sensitiveEntries.length,
    cleanableCount: cleanableEntries.length,
    estimatedBytesRemoved: counters.estimatedBytes,
    inspectMs: +(performance.now() - t0).toFixed(2),
    notes: [
      "Zero-copy File.slice() scanning: video frames in mdat are never decoded or uploaded.",
    ],
  };
}

function stripContainerTree(
  bytes: Uint8Array,
  start: number,
  end: number,
  options: CleanOptions,
  stats: { removedCount: number },
): Uint8Array {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kept: Uint8Array[] = [];
  let offset = start;

  while (offset + 8 <= end) {
    let size = dv.getUint32(offset, false);
    const type = readFourCC(bytes, offset + 4);
    let headerSize = 8;
    if (size === 1 && offset + 16 <= end) {
      size = Number(dv.getBigUint64(offset + 8, false));
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < headerSize || offset + size > end) break;

    if (shouldStripBox(type, options, false)) {
      stats.removedCount++;
    } else if ((type === "udta" || type === "meta") && (options.stripGps || options.stripTimestampsAndAi)) {
      // Partial clean: selectively strip child GPS/AI boxes inside udta
      const inner = stripContainerTree(bytes, offset + headerSize, offset + size, options, stats);
      if (inner.byteLength > 0) kept.push(makeBox(type, inner));
    } else if (type === "mvhd" || type === "tkhd" || type === "mdhd") {
      const copy = bytes.slice(offset, offset + size);
      if (options.stripTimestampsAndAi) {
        const version = copy[headerSize];
        const v = new DataView(copy.buffer, copy.byteOffset + headerSize);
        if (version === 0 && headerSize + 12 <= copy.byteLength) {
          if (v.getUint32(4, false) !== 0 || v.getUint32(8, false) !== 0) {
            v.setUint32(4, 0, false);
            v.setUint32(8, 0, false);
            stats.removedCount++;
          }
        } else if (version === 1 && headerSize + 20 <= copy.byteLength) {
          if (v.getBigUint64(4, false) !== 0n || v.getBigUint64(12, false) !== 0n) {
            v.setBigUint64(4, 0n, false);
            v.setBigUint64(12, 0n, false);
            stats.removedCount++;
          }
        }
      }
      kept.push(copy);
    } else if (CONTAINER_BOXES.has(type)) {
      const inner = stripContainerTree(bytes, offset + headerSize, offset + size, options, stats);
      kept.push(makeBox(type, inner));
    } else {
      kept.push(bytes.subarray(offset, offset + size));
    }
    offset += size;
  }

  return concatUint8(kept);
}

function adjustChunkOffsets(moovBytes: Uint8Array, delta: number): void {
  if (delta === 0) return;
  const dv = new DataView(moovBytes.buffer, moovBytes.byteOffset, moovBytes.byteLength);

  function walk(start: number, end: number): void {
    let offset = start;
    while (offset + 8 <= end) {
      let size = dv.getUint32(offset, false);
      const type = readFourCC(moovBytes, offset + 4);
      let headerSize = 8;
      if (size === 1 && offset + 16 <= end) {
        size = Number(dv.getBigUint64(offset + 8, false));
        headerSize = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < headerSize || offset + size > end) break;

      if (type === "stco" && offset + headerSize + 8 <= end) {
        const count = dv.getUint32(offset + headerSize + 4, false);
        for (let i = 0; i < count; i++) {
          const p = offset + headerSize + 8 + i * 4;
          if (p + 4 <= end) {
            const nextVal = dv.getUint32(p, false) + delta;
            dv.setUint32(p, Math.max(0, nextVal) >>> 0, false);
          }
        }
      } else if (type === "co64" && offset + headerSize + 8 <= end) {
        const count = dv.getUint32(offset + headerSize + 4, false);
        for (let i = 0; i < count; i++) {
          const p = offset + headerSize + 8 + i * 8;
          if (p + 8 <= end) {
            const nextVal = dv.getBigUint64(p, false) + BigInt(delta);
            dv.setBigUint64(p, nextVal > 0n ? nextVal : 0n, false);
          }
        }
      } else if (CONTAINER_BOXES.has(type)) {
        walk(offset + headerSize, offset + size);
      }
      offset += size;
    }
  }

  walk(8, moovBytes.byteLength);
}

export async function cleanMp4Blob(
  blob: Blob,
  format: SupportedFormat,
  options: CleanOptions,
): Promise<{ cleanedBlob: Blob; removedCount: number; cleanMs: number }> {
  const t0 = performance.now();
  const topBoxes = await scanTopLevelBoxes(blob);
  const stats = { removedCount: 0 };

  const oldMdat = topBoxes.find((b) => b.type === "mdat");
  const parts: BlobPart[] = [];
  let newMdatOffset = 0;
  let runningOffset = 0;
  let moovPartIndex = -1;
  let rebuiltMoov: Uint8Array | null = null;

  for (const box of topBoxes) {
    if (shouldStripBox(box.type, options, true)) {
      stats.removedCount++;
      continue;
    }

    if (box.type === "moov") {
      const moovBytes = new Uint8Array(await blob.slice(box.offset, box.offset + box.size).arrayBuffer());
      const inner = stripContainerTree(moovBytes, box.headerSize, moovBytes.byteLength, options, stats);
      rebuiltMoov = makeBox("moov", inner);
      moovPartIndex = parts.length;
      parts.push(rebuiltMoov as unknown as BlobPart);
      runningOffset += rebuiltMoov.byteLength;
    } else {
      if (box.type === "mdat") {
        newMdatOffset = runningOffset;
      }
      // Zero-copy slice for large mdat payloads!
      parts.push(blob.slice(box.offset, box.offset + box.size));
      runningOffset += box.size;
    }
  }

  if (oldMdat && rebuiltMoov && moovPartIndex !== -1) {
    const delta = newMdatOffset - oldMdat.offset;
    adjustChunkOffsets(rebuiltMoov, delta);
    parts[moovPartIndex] = rebuiltMoov as unknown as BlobPart;
  }

  const mimeType = format === "mov" ? "video/quicktime" : "video/mp4";
  const cleanedBlob = new Blob(parts, { type: mimeType });
  return {
    cleanedBlob,
    removedCount: stats.removedCount,
    cleanMs: +(performance.now() - t0).toFixed(2),
  };
}
