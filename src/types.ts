export type SupportedFormat = "mp4" | "mov" | "m4v" | "pdf" | "jpeg" | "png" | "webp";

export type FileCategory = "video" | "pdf" | "image";

export type RiskLevel = "high" | "medium" | "low" | "safe";

export type MetadataCategory = "gps" | "device" | "timestamp" | "ai" | "author" | "stream";

export interface CleanOptions {
  stripGps: boolean;
  stripDeviceAndAuthor: boolean;
  stripTimestampsAndAi: boolean;
}

export const DEFAULT_CLEAN_OPTIONS: CleanOptions = {
  stripGps: true,
  stripDeviceAndAuthor: true,
  stripTimestampsAndAi: true,
};

export interface MetadataEntry {
  id: string;
  label: string;
  atomPath: string;
  value: string;
  category: MetadataCategory;
  risk: RiskLevel;
  willStrip: boolean;
  actionPreview: string;
}

export interface ContainerNode {
  type: string;
  offset: number;
  size: number;
  status: "kept" | "stripped" | "modified";
  note?: string;
  children?: ContainerNode[];
}

export interface InspectionReport {
  fileName: string;
  fileSize: number;
  mimeType: string;
  format: SupportedFormat;
  formatLabel: string;
  category: FileCategory;
  entries: MetadataEntry[];
  containerTree?: ContainerNode[];
  sensitiveCount: number;
  cleanableCount: number;
  estimatedBytesRemoved: number;
  inspectMs: number;
  notes: string[];
}

export interface CleanResult {
  cleanedBlob: Blob;
  cleanedFileName: string;
  originalSize: number;
  cleanedSize: number;
  bytesRemoved: number;
  removedCount: number;
  remainingSensitiveCount: number;
  verifiedZeroRemaining: boolean;
  cleanMs: number;
  recheckReport: InspectionReport;
}

export interface AuditCertificateJson {
  schemaVersion: "1.0";
  tool: "LocalMetaClean (localmetaclean.com)";
  processingMode: "100% client-side browser memory (0 uploads)";
  auditedAtUtc: string;
  fileName: string;
  cleanedFileName: string;
  format: string;
  originalBytes: number;
  cleanedBytes: number;
  bytesRemoved: number;
  cleanDurationMs: number;
  optionsApplied: CleanOptions;
  sensitiveTagsDetectedBefore: number;
  sensitiveTagsRemainingAfter: number;
  verifiedZeroSensitiveTags: boolean;
  diff: Array<{
    field: string;
    containerPath: string;
    risk: RiskLevel;
    before: string;
    after: string;
  }>;
}
