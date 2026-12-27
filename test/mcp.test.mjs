import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function u32be(val) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0, false);
  return b;
}

function ascii(str) {
  const b = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) b[i] = str.charCodeAt(i) & 0xff;
  return b;
}

function concatBytes(parts) {
  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function makeBox(type, payload) {
  return concatBytes([u32be(8 + payload.byteLength), ascii(type), payload]);
}

function buildSyntheticMp4Bytes() {
  const ftyp = makeBox("ftyp", concatBytes([ascii("isom"), u32be(512), ascii("isomiso2mp41")]));
  const mvhdPayload = new Uint8Array(100);
  const mvhdView = new DataView(mvhdPayload.buffer);
  const macSec = Math.floor(Date.UTC(2026, 10, 18, 14, 32, 9) / 1000) + 2082844800;
  mvhdView.setUint32(4, macSec, false);
  mvhdView.setUint32(8, macSec + 45, false);
  mvhdView.setUint32(12, 1000, false);
  mvhdView.setUint32(16, 12500, false);
  const mvhd = makeBox("mvhd", mvhdPayload);

  const gpsAtom = makeBox("\u00A9xyz", ascii("+37.7749-122.4194+015.000/"));
  const deviceAtom = makeBox("\u00A9too", ascii("Apple iPhone 15 Pro"));
  const udta = makeBox("udta", concatBytes([gpsAtom, deviceAtom]));

  const stcoPayload = new Uint8Array(8 + 4 * 4);
  new DataView(stcoPayload.buffer).setUint32(4, 4, false);
  const stco = makeBox("stco", stcoPayload);
  const trak = makeBox("trak", makeBox("mdia", makeBox("minf", makeBox("stbl", stco))));
  const moov = makeBox("moov", concatBytes([mvhd, udta, trak]));

  const uuidPayload = concatBytes([
    new Uint8Array(16).fill(0xbe),
    ascii("<?xpacket begin=''?><x:xmpmeta>c2pa.claim</x:xmpmeta>"),
  ]);
  const uuid = makeBox("uuid", uuidPayload);

  const mdatPayload = new Uint8Array(64 * 1024);
  for (let i = 0; i < 4; i++) mdatPayload[i * 4096] = 0x55 + i;
  const mdatStart = ftyp.byteLength + moov.byteLength + uuid.byteLength + 8;

  const stcoSig = ascii("stco");
  for (let i = 0; i < moov.byteLength - 4; i++) {
    if (
      moov[i] === stcoSig[0] &&
      moov[i + 1] === stcoSig[1] &&
      moov[i + 2] === stcoSig[2] &&
      moov[i + 3] === stcoSig[3]
    ) {
      const dv = new DataView(moov.buffer, moov.byteOffset + i + 4);
      for (let k = 0; k < 4; k++) {
        dv.setUint32(8 + k * 4, mdatStart + k * 4096, false);
      }
      break;
    }
  }

  const mdat = makeBox("mdat", mdatPayload);
  return concatBytes([ftyp, moov, uuid, mdat]);
}

test("localmetaclean-mcp inspect and strip round-trip over stdio", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmc-mcp-"));
  const inFile = path.join(tmpDir, "sample.mp4");
  const outFile = path.join(tmpDir, "sample.clean.mp4");
  await writeFile(inFile, buildSyntheticMp4Bytes());

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("dist/index.js")],
  });
  const client = new Client({ name: "lmc-test-client", version: "0.0.1" });

  try {
    await client.connect(transport);
    const listRes = await client.listTools();
    const names = listRes.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["inspect_video_metadata", "strip_video_metadata"]);

    const inspectRes = await client.callTool({
      name: "inspect_video_metadata",
      arguments: { filePath: inFile },
    });
    const inspectJson = JSON.parse(inspectRes.content[0].text);
    assert.ok(inspectJson.sensitiveCount >= 3, `expected >=3 sensitive tags, got ${inspectJson.sensitiveCount}`);

    const stripRes = await client.callTool({
      name: "strip_video_metadata",
      arguments: { inputPath: inFile, outputPath: outFile },
    });
    const stripJson = JSON.parse(stripRes.content[0].text);
    assert.equal(stripJson.verifiedZeroRemaining, true);
    assert.equal(stripJson.remainingSensitiveCount, 0);
    assert.ok(stripJson.bytesRemoved > 0);

    const outBuf = await readFile(outFile);
    assert.ok(outBuf.byteLength < buildSyntheticMp4Bytes().byteLength);
  } finally {
    await client.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
