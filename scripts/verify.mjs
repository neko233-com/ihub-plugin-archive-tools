import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import {
  ZIP_LIMITS,
  downloadNameForZipEntry,
  inspectZipCentralDirectory,
} from "../src/archive-safety.js";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(scriptDirectory, "..");
const verificationParent = path.join(packageRoot, "tmp", "archive");

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Verification failed: ${message}`);
  }
}

function expectReject(label, operation, expectedText) {
  try {
    operation();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    assert(!expectedText || message.includes(expectedText), `${label} rejected with an unexpected message: ${message}`);
    return;
  }
  throw new Error(`Verification failed: ${label} was unexpectedly accepted`);
}

function concat(parts) {
  const totalLength = parts.reduce((total, part) => total + part.byteLength, 0);
  const output = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

/** Makes a tiny standard STORE ZIP for central-directory rejection fixtures. */
function createStoredZip(name, content = new Uint8Array()) {
  const encodedName = new TextEncoder().encode(name);
  const localHeader = new Uint8Array(30 + encodedName.byteLength);
  const localView = new DataView(localHeader.buffer);
  localView.setUint32(0, 0x04034b50, true);
  localView.setUint16(4, 20, true);
  localView.setUint16(6, 0x0800, true);
  localView.setUint16(8, 0, true);
  localView.setUint32(18, content.byteLength, true);
  localView.setUint32(22, content.byteLength, true);
  localView.setUint16(26, encodedName.byteLength, true);
  localHeader.set(encodedName, 30);

  const centralHeader = new Uint8Array(46 + encodedName.byteLength);
  const centralView = new DataView(centralHeader.buffer);
  centralView.setUint32(0, 0x02014b50, true);
  centralView.setUint16(4, 0x0314, true);
  centralView.setUint16(6, 20, true);
  centralView.setUint16(8, 0x0800, true);
  centralView.setUint16(10, 0, true);
  centralView.setUint32(20, content.byteLength, true);
  centralView.setUint32(24, content.byteLength, true);
  centralView.setUint16(28, encodedName.byteLength, true);
  centralHeader.set(encodedName, 46);

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, 1, true);
  eocdView.setUint16(10, 1, true);
  eocdView.setUint32(12, centralHeader.byteLength, true);
  eocdView.setUint32(16, localHeader.byteLength + content.byteLength, true);
  return concat([localHeader, content, centralHeader, eocd]);
}

function findSignature(bytes, signature) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 0; offset <= bytes.byteLength - 4; offset += 1) {
    if (view.getUint32(offset, true) === signature) {
      return offset;
    }
  }
  throw new Error(`Signature ${signature.toString(16)} missing from fixture.`);
}

async function removeEmptyParent() {
  try {
    if ((await fs.readdir(verificationParent)).length === 0) {
      await fs.rmdir(verificationParent);
      await fs.rmdir(path.dirname(verificationParent)).catch(() => undefined);
    }
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

async function createSafeFixture(destination) {
  const zip = new JSZip();
  const fixedDate = new Date("2026-01-01T00:00:00.000Z");
  zip.file("alpha.txt", "alpha fixture\n", { date: fixedDate, createFolders: false, compression: "STORE" });
  zip.file("nested/beta.txt", "beta fixture\n", { date: fixedDate, createFolders: false, compression: "STORE" });
  const bytes = await zip.generateAsync({
    type: "uint8array",
    compression: "STORE",
    platform: "DOS",
    comment: "",
  });
  await fs.writeFile(destination, bytes);
  return bytes;
}

async function run() {
  await fs.mkdir(verificationParent, { recursive: true });
  const workingDirectory = await fs.mkdtemp(path.join(verificationParent, "verify-"));
  try {
    const safeFixturePath = path.join(workingDirectory, "safe-fixture.zip");
    const safeBytes = await createSafeFixture(safeFixturePath);
    const preflight = inspectZipCentralDirectory(safeBytes);
    assert(preflight.entries.length === 2, "safe fixture must expose exactly two file entries");
    assert(preflight.entries[0].name === "alpha.txt", "first fixture entry must be alpha.txt");
    assert(preflight.entries[1].name === "nested/beta.txt", "second fixture entry must retain safe nested path");
    assert(preflight.totalUncompressedBytes === 27, "safe fixture declared bytes must stay deterministic");
    assert(downloadNameForZipEntry("nested/beta.txt") === "nested__beta.txt", "download names must flatten ZIP paths");

    const loaded = await JSZip.loadAsync(safeBytes, { checkCRC32: false, createFolders: false });
    const selectedEntry = loaded.file("nested/beta.txt");
    const alphaEntry = loaded.file("alpha.txt");
    assert(Boolean(alphaEntry && selectedEntry), "JSZip must load both preflight-approved fixture entries");
    assert(
      selectedEntry._data.compressedSize === preflight.entries[1].compressedSize
        && selectedEntry._data.uncompressedSize === preflight.entries[1].uncompressedSize,
      "JSZip loaded metadata must match the central-directory preflight before extraction",
    );
    assert(await alphaEntry.async("string") === "alpha fixture\n", "alpha extraction content must round-trip");
    assert(await selectedEntry.async("string") === "beta fixture\n", "selective beta extraction content must round-trip");

    const zipSlipFixture = createStoredZip("../escape.txt", new TextEncoder().encode("blocked"));
    expectReject("zip-slip entry", () => inspectZipCentralDirectory(zipSlipFixture), "..");

    const overDeclaredFixture = createStoredZip("declared.txt", new Uint8Array([1]));
    const overDeclaredCentralOffset = findSignature(overDeclaredFixture, 0x02014b50);
    new DataView(overDeclaredFixture.buffer).setUint32(
      overDeclaredCentralOffset + 24,
      ZIP_LIMITS.maxEntryUncompressedBytes + 1,
      true,
    );
    expectReject("over-declared entry", () => inspectZipCentralDirectory(overDeclaredFixture), "超过");

    const compressedFixtureZip = new JSZip();
    compressedFixtureZip.file("compressible.txt", new Uint8Array(128 * 1024), {
      date: new Date("2026-01-01T00:00:00.000Z"),
      createFolders: false,
      compression: "DEFLATE",
    });
    const compressedFixture = await compressedFixtureZip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    expectReject("excessive compression ratio", () => inspectZipCentralDirectory(compressedFixture), "压缩率");

    const encryptedFixture = createStoredZip("encrypted.txt", new Uint8Array([1]));
    const encryptedCentralOffset = findSignature(encryptedFixture, 0x02014b50);
    new DataView(encryptedFixture.buffer).setUint16(encryptedCentralOffset + 8, 0x0801, true);
    expectReject("encrypted flag", () => inspectZipCentralDirectory(encryptedFixture), "加密");

    const zip64Fixture = createStoredZip("zip64.txt", new Uint8Array([1]));
    const zip64EocdOffset = findSignature(zip64Fixture, 0x06054b50);
    new DataView(zip64Fixture.buffer).setUint16(zip64EocdOffset + 8, 0xffff, true);
    new DataView(zip64Fixture.buffer).setUint16(zip64EocdOffset + 10, 0xffff, true);
    expectReject("ZIP64 sentinel", () => inspectZipCentralDirectory(zip64Fixture), "ZIP64");

    console.log("Archive Tools verification passed: safe ZIP entries=2; selective extraction content verified; zip-slip, over-declared size, compression-ratio, encrypted, and ZIP64 fixtures rejected before extraction.");
  } finally {
    await fs.rm(workingDirectory, { recursive: true, force: true });
    await removeEmptyParent();
    console.log("Temporary ZIP verification artifacts were cleaned.");
  }
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
