#!/usr/bin/env node
import { readFile, writeFile, stat } from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { inspectMp4Blob, cleanMp4Blob } from "./mp4.js";
import type { CleanOptions, SupportedFormat } from "./types.js";

function detectVideoFormat(filePath: string): SupportedFormat {
  const ext = path.extname(filePath).toLowerCase().replace(/^\./, "");
  if (ext === "mp4" || ext === "mov" || ext === "m4v") {
    return ext;
  }
  throw new Error(
    `Unsupported container extension ".${ext || "unknown"}". localmetaclean-mcp only supports .mp4, .mov, and .m4v (ISO BMFF) without re-encoding.`,
  );
}

function defaultOutputPath(inputPath: string): string {
  const parsed = path.parse(inputPath);
  return path.join(parsed.dir, `${parsed.name}.clean${parsed.ext}`);
}

async function readLocalBlob(filePath: string): Promise<{ blob: Blob; fileName: string; size: number }> {
  const resolved = path.resolve(filePath);
  const info = await stat(resolved);
  if (!info.isFile()) {
    throw new Error(`Not a regular file: ${resolved}`);
  }
  const buf = await readFile(resolved);
  return {
    blob: new Blob([buf]),
    fileName: path.basename(resolved),
    size: info.size,
  };
}

const server = new McpServer({
  name: "localmetaclean-mcp",
  version: "0.1.0",
});

server.tool(
  "inspect_video_metadata",
  "Inspect metadata tags (GPS, device/software, timestamps, XMP/C2PA) and ISO BMFF container boxes in a local MP4, MOV, or M4V video file. Zero uploads.",
  {
    filePath: z.string().min(1).describe("Absolute or relative path to a local .mp4, .mov, or .m4v file"),
    stripGps: z.boolean().optional().default(true).describe("Preview stripping GPS location tags"),
    stripDeviceAndAuthor: z.boolean().optional().default(true).describe("Preview stripping device, camera, and author tags"),
    stripTimestampsAndAi: z.boolean().optional().default(true).describe("Preview stripping timestamps and XMP/C2PA boxes"),
  },
  async ({ filePath, stripGps, stripDeviceAndAuthor, stripTimestampsAndAi }) => {
    const format = detectVideoFormat(filePath);
    const { blob, fileName } = await readLocalBlob(filePath);
    const options: CleanOptions = {
      stripGps,
      stripDeviceAndAuthor,
      stripTimestampsAndAi,
    };
    const report = await inspectMp4Blob(blob, fileName, format, options);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              fileName: report.fileName,
              fileSize: report.fileSize,
              format: report.format,
              sensitiveCount: report.sensitiveCount,
              cleanableCount: report.cleanableCount,
              estimatedBytesRemoved: report.estimatedBytesRemoved,
              inspectMs: report.inspectMs,
              entries: report.entries,
              containerTree: report.containerTree,
              notes: report.notes,
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

server.tool(
  "strip_video_metadata",
  "Losslessly strip hidden metadata from a local MP4, MOV, or M4V video file without re-encoding. Re-indexes stco/co64 chunk offsets, writes a cleaned output file, and runs a second-pass verification scan.",
  {
    inputPath: z.string().min(1).describe("Path to the source .mp4, .mov, or .m4v file"),
    outputPath: z.string().optional().describe("Optional output path (defaults to <name>.clean.<ext> next to inputPath)"),
    stripGps: z.boolean().optional().default(true).describe("Strip GPS location atoms"),
    stripDeviceAndAuthor: z.boolean().optional().default(true).describe("Strip device, encoder, and author tags"),
    stripTimestampsAndAi: z.boolean().optional().default(true).describe("Zero mvhd/tkhd/mdhd timestamps and remove XMP/C2PA uuid boxes"),
  },
  async ({ inputPath, outputPath, stripGps, stripDeviceAndAuthor, stripTimestampsAndAi }) => {
    const format = detectVideoFormat(inputPath);
    const resolvedIn = path.resolve(inputPath);
    const resolvedOut = outputPath ? path.resolve(outputPath) : defaultOutputPath(resolvedIn);
    if (resolvedOut === resolvedIn) {
      throw new Error("outputPath must be different from inputPath to avoid overwriting the original video.");
    }

    const { blob, fileName, size: originalSize } = await readLocalBlob(resolvedIn);
    const options: CleanOptions = {
      stripGps,
      stripDeviceAndAuthor,
      stripTimestampsAndAi,
    };
    const result = await cleanMp4Blob(blob, format, options);
    const verifyReport = await inspectMp4Blob(result.cleanedBlob, path.basename(resolvedOut), format, options);
    const cleanedBytes = new Uint8Array(await result.cleanedBlob.arrayBuffer());
    await writeFile(resolvedOut, cleanedBytes);
    const cleanedSize = cleanedBytes.byteLength;

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              inputPath: resolvedIn,
              outputPath: resolvedOut,
              fileName,
              originalSize,
              cleanedSize,
              bytesRemoved: Math.max(0, originalSize - cleanedSize),
              removedCount: result.removedCount,
              remainingSensitiveCount: verifyReport.sensitiveCount,
              verifiedZeroRemaining: verifyReport.sensitiveCount === 0,
              cleanMs: result.cleanMs,
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("localmetaclean-mcp fatal error:", err);
  process.exit(1);
});
