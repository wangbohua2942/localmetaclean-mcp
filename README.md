# localmetaclean-mcp

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-wangbohua2942-localmetaclean-mcp-ad6c25a1/badge.svg)](https://www.tensorblock.co/mcp/servers/github-wangbohua2942-localmetaclean-mcp-ad6c25a1)

Local, zero-upload Model Context Protocol (`stdio`) server for inspecting and losslessly stripping hidden metadata from `MP4`, `MOV`, and `M4V` videos—without `ffmpeg.wasm`, cloud uploads, API keys, or re-encoding.

Powered by the MIT-licensed [`mp4-atom-stripper`](https://github.com/wangbohua2942/mp4-atom-stripper) ISO BMFF engine.

Web UI (video, PDF, and photo): **[LocalMetaClean — Remove Metadata from Video](https://localmetaclean.com/remove-metadata-from-video/)** · **[Video Metadata Viewer](https://localmetaclean.com/video-metadata-viewer/)** · **[PDF Cleaner](https://localmetaclean.com/remove-metadata-from-pdf/)** · **[Photo EXIF/C2PA Cleaner](https://localmetaclean.com/remove-metadata-from-photo/)**

## Tools

| Tool | Description |
| :--- | :--- |
| `inspect_video_metadata` | Reads local `MP4` / `MOV` / `M4V` container headers and reports GPS coordinates (`©xyz`, QuickTime ISO6709, `loci`), device/software tags, timestamps (`mvhd`/`tkhd`/`mdhd`), XMP/C2PA `uuid` boxes, and container tree structure. |
| `strip_video_metadata` | Removes selected metadata boxes losslessly, zeros timestamps, automatically re-indexes 32-bit `stco` and 64-bit `co64` chunk offsets, writes a new cleaned file (never overwrites input by default), and runs a second-pass verification scan. |

## Install & Configure

Requires Node.js 20+ (native `Blob` support).

### Claude Code

```bash
claude mcp add localmetaclean -- npx -y localmetaclean-mcp
```

### Cursor / Claude Desktop

```json
{
  "mcpServers": {
    "localmetaclean": {
      "command": "npx",
      "args": ["-y", "localmetaclean-mcp"]
    }
  }
}
```

### Run from local clone

```bash
npm install
npm run build
npm test
```

## Supported Scope & Honest Boundaries

- **Supported containers**: ISO BMFF (`MP4`, `MOV`, `M4V`).
- **Not supported**: `MKV`, `AVI`, and `WebM` (returns a clear error instead of silently re-encoding).
- **Privacy**: Runs strictly locally over `stdio`. No files or metadata leave your machine.

## License

MIT © 2026 [Bohua Wang](https://localmetaclean.com/about/) (`feedback@localmetaclean.com`)
