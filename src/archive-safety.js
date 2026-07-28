/*
 * ZIP central-directory preflight shared by the WebView and verify script.
 *
 * JSZip postpones decompression, but loading an archive still parses untrusted
 * directory metadata. This parser rejects formats and declarations outside the
 * bounded, non-ZIP64 contract before JSZip sees the bytes.
 */

export const ZIP_LIMITS = Object.freeze({
  maxArchiveBytes: 35 * 1024 * 1024,
  maxCentralDirectoryBytes: 512 * 1024,
  maxCentralEntries: 400,
  maxFileEntries: 250,
  maxEntryNameBytes: 240,
  maxPathDepth: 8,
  maxEntryUncompressedBytes: 32 * 1024 * 1024,
  maxTotalUncompressedBytes: 100 * 1024 * 1024,
  maxCompressionRatio: 120,
  maxExtractionEntries: 40,
  maxExtractionBytes: 100 * 1024 * 1024,
});

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const ZIP64_SENTINEL_16 = 0xffff;
const ZIP64_SENTINEL_32 = 0xffffffff;
const UTF8_FLAG = 0x0800;
const ENCRYPTED_FLAG = 0x0001;
const SUPPORTED_METHODS = new Set([0, 8]);

function fail(message) {
  throw new Error(message);
}

function asBytes(input) {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

function readU16(view, offset) {
  return view.getUint16(offset, true);
}

function readU32(view, offset) {
  return view.getUint32(offset, true);
}

function findEndOfCentralDirectory(bytes, view) {
  const smallestEocdLength = 22;
  const maximumCommentLength = 0xffff;
  for (let offset = bytes.byteLength - smallestEocdLength; offset >= Math.max(0, bytes.byteLength - smallestEocdLength - maximumCommentLength); offset -= 1) {
    if (readU32(view, offset) !== EOCD_SIGNATURE) {
      continue;
    }
    const commentLength = readU16(view, offset + 20);
    if (offset + smallestEocdLength + commentLength === bytes.byteLength) {
      return offset;
    }
  }
  fail("不是受支持的 ZIP：找不到有效的中央目录结束记录。");
}

function validateEntryName(nameBytes, flags) {
  if (nameBytes.byteLength === 0 || nameBytes.byteLength > ZIP_LIMITS.maxEntryNameBytes) {
    fail(`ZIP 条目名称必须介于 1 到 ${ZIP_LIMITS.maxEntryNameBytes} 字节之间。`);
  }
  if ((flags & UTF8_FLAG) === 0 && [...nameBytes].some((value) => value > 0x7f)) {
    fail("ZIP 条目名称必须使用 UTF-8（纯 ASCII 旧名称除外）。");
  }
  const name = new TextDecoder("utf-8", { fatal: false }).decode(nameBytes);
  if (!name || /[\u0000-\u001f\u007f]/.test(name)) {
    fail("ZIP 条目名称包含空值或控制字符。");
  }
  if (name.includes("\\") || name.startsWith("/") || /^[a-z]:/i.test(name)) {
    fail("ZIP 条目名称不能是绝对路径或 Windows 路径。");
  }
  const isDirectory = name.endsWith("/");
  const segments = name.split("/");
  const meaningfulSegments = isDirectory ? segments.slice(0, -1) : segments;
  if (meaningfulSegments.length === 0 || meaningfulSegments.length > ZIP_LIMITS.maxPathDepth) {
    fail(`ZIP 条目路径深度不能超过 ${ZIP_LIMITS.maxPathDepth} 层。`);
  }
  if (meaningfulSegments.some((segment) => !segment || segment === "." || segment === "..")) {
    fail("ZIP 条目名称不能包含空路径、. 或 .. 片段。");
  }
  return { name, isDirectory };
}

/** Validates standard single-disk ZIP metadata without inflating any entry. */
export function inspectZipCentralDirectory(input) {
  const bytes = asBytes(input);
  if (bytes.byteLength < 22 || bytes.byteLength > ZIP_LIMITS.maxArchiveBytes) {
    fail(`ZIP 文件必须介于 22 B 和 ${ZIP_LIMITS.maxArchiveBytes / (1024 * 1024)} MiB 之间。`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEndOfCentralDirectory(bytes, view);
  const currentDisk = readU16(view, eocdOffset + 4);
  const centralDirectoryDisk = readU16(view, eocdOffset + 6);
  const entriesOnDisk = readU16(view, eocdOffset + 8);
  const totalEntries = readU16(view, eocdOffset + 10);
  const centralDirectorySize = readU32(view, eocdOffset + 12);
  const centralDirectoryOffset = readU32(view, eocdOffset + 16);

  if (currentDisk !== 0 || centralDirectoryDisk !== 0 || entriesOnDisk !== totalEntries) {
    fail("不支持多磁盘 ZIP。");
  }
  if (
    totalEntries === ZIP64_SENTINEL_16
    || centralDirectorySize === ZIP64_SENTINEL_32
    || centralDirectoryOffset === ZIP64_SENTINEL_32
  ) {
    fail("不支持 ZIP64；请使用较小的标准 ZIP。");
  }
  if (totalEntries > ZIP_LIMITS.maxCentralEntries) {
    fail(`ZIP 中央目录条目不能超过 ${ZIP_LIMITS.maxCentralEntries} 个。`);
  }
  if (centralDirectorySize > ZIP_LIMITS.maxCentralDirectoryBytes) {
    fail(`ZIP 中央目录不能超过 ${ZIP_LIMITS.maxCentralDirectoryBytes / 1024} KiB。`);
  }
  const centralDirectoryEnd = centralDirectoryOffset + centralDirectorySize;
  if (
    centralDirectoryOffset > eocdOffset
    || centralDirectoryEnd < centralDirectoryOffset
    || centralDirectoryEnd > eocdOffset
  ) {
    fail("ZIP 中央目录偏移无效或包含不支持的自解压前缀。");
  }

  const files = [];
  const seenNames = new Set();
  let totalUncompressedBytes = 0;
  let pointer = centralDirectoryOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (pointer + 46 > centralDirectoryEnd || readU32(view, pointer) !== CENTRAL_DIRECTORY_SIGNATURE) {
      fail("ZIP 中央目录条目损坏。");
    }
    const flags = readU16(view, pointer + 8);
    const compressionMethod = readU16(view, pointer + 10);
    const compressedSize = readU32(view, pointer + 20);
    const uncompressedSize = readU32(view, pointer + 24);
    const nameLength = readU16(view, pointer + 28);
    const extraLength = readU16(view, pointer + 30);
    const commentLength = readU16(view, pointer + 32);
    const diskStart = readU16(view, pointer + 34);
    const localHeaderOffset = readU32(view, pointer + 42);
    const variableLength = nameLength + extraLength + commentLength;
    const entryEnd = pointer + 46 + variableLength;

    if (entryEnd < pointer || entryEnd > centralDirectoryEnd) {
      fail("ZIP 中央目录条目长度无效。");
    }
    if ((flags & ENCRYPTED_FLAG) !== 0) {
      fail("不支持加密 ZIP。");
    }
    if (!SUPPORTED_METHODS.has(compressionMethod)) {
      fail("仅支持 STORE 或 DEFLATE ZIP 条目。");
    }
    if (diskStart !== 0 || localHeaderOffset === ZIP64_SENTINEL_32 || compressedSize === ZIP64_SENTINEL_32 || uncompressedSize === ZIP64_SENTINEL_32) {
      fail("不支持 ZIP64 或多磁盘条目。");
    }
    if (localHeaderOffset >= centralDirectoryOffset) {
      fail("ZIP 本地条目偏移无效。");
    }

    const nameBytes = bytes.subarray(pointer + 46, pointer + 46 + nameLength);
    const { name, isDirectory } = validateEntryName(nameBytes, flags);
    if (seenNames.has(name)) {
      fail(`ZIP 包含重复条目名称：${name}`);
    }
    seenNames.add(name);

    if (isDirectory) {
      if (compressedSize !== 0 || uncompressedSize !== 0) {
        fail("目录条目不能声明内容大小。");
      }
    } else {
      if (files.length >= ZIP_LIMITS.maxFileEntries) {
        fail(`ZIP 文件条目不能超过 ${ZIP_LIMITS.maxFileEntries} 个。`);
      }
      if (uncompressedSize > ZIP_LIMITS.maxEntryUncompressedBytes) {
        fail(`条目 ${name} 声明解压后超过 ${ZIP_LIMITS.maxEntryUncompressedBytes / (1024 * 1024)} MiB。`);
      }
      if (compressedSize === 0 && uncompressedSize > 0) {
        fail(`条目 ${name} 的压缩大小无效。`);
      }
      if (compressedSize > 0 && uncompressedSize / compressedSize > ZIP_LIMITS.maxCompressionRatio) {
        fail(`条目 ${name} 的压缩率超过 ${ZIP_LIMITS.maxCompressionRatio}:1。`);
      }
      totalUncompressedBytes += uncompressedSize;
      if (totalUncompressedBytes > ZIP_LIMITS.maxTotalUncompressedBytes) {
        fail(`ZIP 声明解压总量超过 ${ZIP_LIMITS.maxTotalUncompressedBytes / (1024 * 1024)} MiB。`);
      }
      files.push({ name, compressedSize, uncompressedSize, compressionMethod });
    }
    pointer = entryEnd;
  }
  if (pointer !== centralDirectoryEnd) {
    fail("ZIP 中央目录长度与条目不一致。");
  }
  if (files.length === 0) {
    fail("ZIP 中没有可提取的文件条目。");
  }
  return { entries: files, totalUncompressedBytes, totalEntries, centralDirectorySize };
}

/** Converts an already-validated ZIP path to a flat browser download name. */
export function downloadNameForZipEntry(name) {
  const flattened = name.replace(/\//g, "__").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim();
  return (flattened || "archive-entry").slice(0, 180);
}

/** File MIME metadata is not reliable, so the extension is only a routing hint. */
export function looksLikeZipFile(file) {
  return file.type === "application/zip" || file.type === "application/x-zip-compressed" || /\.zip$/i.test(file.name);
}
