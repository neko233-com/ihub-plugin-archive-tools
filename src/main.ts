import JSZip from "jszip";
import {
  ZIP_LIMITS,
  downloadNameForZipEntry,
  inspectZipCentralDirectory,
  looksLikeZipFile,
} from "./archive-safety";
import {
  bootstrapPlugin,
  createDevelopmentBridge,
  hasIHubHost,
  type Disposable,
  type PluginContext,
} from "./ihub-sdk";
import "./style.css";

const PLUGIN_ID = "ihub-plugin-archive-tools";
const MAX_CREATE_FILES = 50;
const MAX_CREATE_FILE_BYTES = 20 * 1024 * 1024;
const MAX_CREATE_TOTAL_BYTES = 100 * 1024 * 1024;
const MAX_CREATED_ZIP_BYTES = 120 * 1024 * 1024;
const MAX_RESULT_ITEMS = 60;

type StatusTone = "ready" | "success" | "error" | "working";

interface QueuedFile {
  id: string;
  file: File;
}

interface ZipObject {
  name: string;
  dir: boolean;
  unsafeOriginalName?: string;
  async(type: "blob"): Promise<Blob>;
  _data?: {
    compressedSize?: number;
    uncompressedSize?: number;
  };
}

interface LoadedEntry {
  id: string;
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  selected: boolean;
  zipObject: ZipObject;
}

interface LoadedArchive {
  file: File;
  zip: JSZip;
  entries: LoadedEntry[];
  totalUncompressedBytes: number;
  centralDirectorySize: number;
}

interface PendingOutput {
  name: string;
  kind: string;
  detail: string;
  blob: Blob;
}

interface GeneratedOutput {
  id: string;
  name: string;
  kind: string;
  detail: string;
  size: number;
  url: string;
}

const isPreview = !hasIHubHost();
const previewBridge = isPreview ? createDevelopmentBridge() : undefined;
let fileSequence = 0;
let entrySequence = 0;
let outputSequence = 0;
let queuedFiles: QueuedFile[] = [];
let loadedArchive: LoadedArchive | null = null;
let outputs: GeneratedOutput[] = [];
let busy = false;
let runtime: Disposable | null = null;

const rootCandidate = document.querySelector<HTMLElement>("#app");
if (!rootCandidate) {
  throw new Error("The Archive Tools plugin root is missing.");
}
const root: HTMLElement = rootCandidate;

root.innerHTML = `
  <main class="archive-tools" aria-labelledby="archive-tools-title">
    <header class="archive-tools__header">
      <div class="archive-tools__brand">
        <span class="archive-tools__mark" aria-hidden="true"><i></i><i></i><i></i></span>
        <div>
          <p class="archive-tools__eyebrow">IHUB · LOCAL ARCHIVE TOOLS</p>
          <h1 id="archive-tools-title">归档工作台</h1>
          <p class="archive-tools__subtitle">创建 ZIP，或逐项准备你选择的压缩包内容</p>
        </div>
      </div>
      <span class="archive-tools__local-badge"><span aria-hidden="true">●</span> 仅本地 · 不写磁盘</span>
    </header>

    <section class="archive-tools__consent" aria-labelledby="archive-consent-title">
      <div>
        <p class="archive-tools__section-label">CONSENT-FIRST</p>
        <h2 id="archive-consent-title">选择、检查、生成；每一步都留在当前窗口</h2>
      </div>
      <ul>
        <li>仅处理你选择或拖入的 <code>File</code> 对象</li>
        <li>不上传，不读取文件路径，也不调用原生文件系统</li>
        <li>ZIP 先预检，再逐项解压</li>
      </ul>
    </section>

    <section class="archive-tools__workspace" aria-label="ZIP 创建和检查工作区">
      <section class="archive-tools__create-panel" aria-labelledby="create-title">
        <div class="archive-tools__panel-heading">
          <div>
            <p class="archive-tools__section-label">CREATE ZIP</p>
            <h2 id="create-title">待压缩文件</h2>
          </div>
          <output id="create-count" class="archive-tools__count">0 / 50</output>
        </div>
        <p class="archive-tools__panel-note">文件只进入当前 WebView 内存；ZIP 创建后会停留在“待下载结果”。</p>

        <input id="create-file-input" class="archive-tools__file-input" type="file" multiple />
        <div id="create-drop-zone" class="archive-tools__drop-zone" role="button" tabindex="0" aria-describedby="create-drop-note">
          <span class="archive-tools__drop-icon" aria-hidden="true">⇩</span>
          <strong>拖入文件，或从本机选择</strong>
          <span id="create-drop-note">最多 50 个、单个 20 MiB、总计 100 MiB</span>
          <button id="choose-create-files" class="archive-tools__secondary-button" type="button">选择文件</button>
        </div>

        <div id="create-file-list" class="archive-tools__file-list" aria-live="polite"></div>
        <div class="archive-tools__create-footer">
          <button id="create-zip" class="archive-tools__primary-button" type="button">创建 ZIP</button>
          <button id="clear-create-files" class="archive-tools__quiet-button" type="button">清空队列</button>
        </div>
      </section>

      <section class="archive-tools__inspect-panel" aria-labelledby="inspect-title">
        <div class="archive-tools__panel-heading archive-tools__inspect-heading">
          <div>
            <p class="archive-tools__section-label">INSPECT ZIP</p>
            <h2 id="inspect-title">检查并选择条目</h2>
            <p id="archive-summary" class="archive-tools__panel-note">尚未选择 ZIP。读取前会限制条目数、声明解压大小和压缩比。</p>
          </div>
          <span id="archive-state" class="archive-tools__state-pill">等待 ZIP</span>
        </div>

        <input id="zip-file-input" class="archive-tools__file-input" type="file" accept=".zip,application/zip,application/x-zip-compressed" />
        <div id="zip-drop-zone" class="archive-tools__zip-drop-zone" role="button" tabindex="0" aria-describedby="zip-drop-note">
          <span class="archive-tools__zip-icon" aria-hidden="true">⌁</span>
          <div>
            <strong>选择或拖入一个 ZIP</strong>
            <span id="zip-drop-note">最多 35 MiB；拒绝 ZIP64、多盘、加密和超限声明</span>
          </div>
          <button id="choose-zip" class="archive-tools__secondary-button" type="button">选择 ZIP</button>
        </div>

        <div class="archive-tools__entry-toolbar">
          <p id="entry-summary">未加载条目。</p>
          <div>
            <button id="select-all-entries" class="archive-tools__quiet-button" type="button">全选</button>
            <button id="clear-entry-selection" class="archive-tools__quiet-button" type="button">取消选择</button>
          </div>
        </div>
        <div id="entry-list" class="archive-tools__entry-list" aria-live="polite"></div>
        <div class="archive-tools__extract-footer">
          <button id="prepare-extraction" class="archive-tools__primary-button" type="button">准备选中条目</button>
          <button id="clear-archive" class="archive-tools__quiet-button" type="button">移除 ZIP</button>
        </div>
      </section>
    </section>

    <section class="archive-tools__outputs" aria-labelledby="output-title">
      <div class="archive-tools__panel-heading">
        <div>
          <p class="archive-tools__section-label">EXPLICIT DOWNLOADS</p>
          <h2 id="output-title">待你点击下载的结果</h2>
        </div>
        <span id="output-count" class="archive-tools__count">0 个结果</span>
      </div>
      <p class="archive-tools__panel-note">创建或解压不会自动下载。每个结果都要由你单独确认。</p>
      <div id="output-list" class="archive-tools__output-list" aria-live="polite"></div>
    </section>

    <footer class="archive-tools__status" data-tone="ready" aria-live="polite">
      <span class="archive-tools__status-dot" aria-hidden="true"></span>
      <p id="status-message">正在准备本地 ZIP 处理器…</p>
    </footer>
  </main>
`;

function requiredElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing Archive Tools element: #${id}`);
  }
  return element as T;
}

const createFileInput = requiredElement<HTMLInputElement>("create-file-input");
const chooseCreateFilesButton = requiredElement<HTMLButtonElement>("choose-create-files");
const createDropZone = requiredElement<HTMLElement>("create-drop-zone");
const createCount = requiredElement<HTMLOutputElement>("create-count");
const createFileList = requiredElement<HTMLElement>("create-file-list");
const createZipButton = requiredElement<HTMLButtonElement>("create-zip");
const clearCreateFilesButton = requiredElement<HTMLButtonElement>("clear-create-files");
const zipFileInput = requiredElement<HTMLInputElement>("zip-file-input");
const chooseZipButton = requiredElement<HTMLButtonElement>("choose-zip");
const zipDropZone = requiredElement<HTMLElement>("zip-drop-zone");
const archiveSummary = requiredElement<HTMLElement>("archive-summary");
const archiveState = requiredElement<HTMLElement>("archive-state");
const entrySummary = requiredElement<HTMLElement>("entry-summary");
const entryList = requiredElement<HTMLElement>("entry-list");
const selectAllEntriesButton = requiredElement<HTMLButtonElement>("select-all-entries");
const clearEntrySelectionButton = requiredElement<HTMLButtonElement>("clear-entry-selection");
const prepareExtractionButton = requiredElement<HTMLButtonElement>("prepare-extraction");
const clearArchiveButton = requiredElement<HTMLButtonElement>("clear-archive");
const outputCount = requiredElement<HTMLElement>("output-count");
const outputList = requiredElement<HTMLElement>("output-list");
const statusMessage = requiredElement<HTMLElement>("status-message");

function nextId(kind: "file" | "entry" | "output"): string {
  if (kind === "file") {
    fileSequence += 1;
    return `${kind}-${fileSequence}`;
  }
  if (kind === "entry") {
    entrySequence += 1;
    return `${kind}-${entrySequence}`;
  }
  outputSequence += 1;
  return `${kind}-${outputSequence}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.ceil(bytes / 1024))} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MiB`;
}

function formatRatio(compressedBytes: number, uncompressedBytes: number): string {
  if (uncompressedBytes === 0) {
    return "空";
  }
  return `${Math.max(1, Math.round(uncompressedBytes / Math.max(compressedBytes, 1)))}:1`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "无法完成本地 ZIP 操作。";
}

function setStatus(message: string, tone: StatusTone = "ready"): void {
  statusMessage.textContent = message;
  statusMessage.parentElement?.setAttribute("data-tone", tone);
}

function textElement<K extends keyof HTMLElementTagNameMap>(tagName: K, text: string, className?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tagName);
  element.textContent = text;
  if (className) {
    element.className = className;
  }
  return element;
}

function button(label: string, action: string, className = "archive-tools__icon-button"): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.dataset.action = action;
  element.textContent = label;
  return element;
}

function totalQueuedBytes(): number {
  return queuedFiles.reduce((total, item) => total + item.file.size, 0);
}

function selectedEntries(): LoadedEntry[] {
  return loadedArchive?.entries.filter((entry) => entry.selected) ?? [];
}

function normalizedCreateEntryName(name: string): string {
  const normalized = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
  return normalized || "file";
}

function uniqueName(name: string, usedNames: Set<string>): string {
  if (!usedNames.has(name)) {
    usedNames.add(name);
    return name;
  }
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  let counter = 2;
  while (true) {
    const candidate = `${stem} (${counter})${extension}`;
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return candidate;
    }
    counter += 1;
  }
}

function renderCreateQueue(): void {
  createFileList.replaceChildren();
  createCount.textContent = `${queuedFiles.length} / ${MAX_CREATE_FILES}`;
  createZipButton.disabled = busy || queuedFiles.length === 0;
  clearCreateFilesButton.disabled = busy || queuedFiles.length === 0;
  chooseCreateFilesButton.disabled = busy || queuedFiles.length >= MAX_CREATE_FILES;
  createDropZone.dataset.disabled = String(busy || queuedFiles.length >= MAX_CREATE_FILES);

  if (queuedFiles.length === 0) {
    createFileList.append(textElement("p", "没有待压缩文件。拖入文件或点击“选择文件”。", "archive-tools__empty"));
    return;
  }

  for (const [index, item] of queuedFiles.entries()) {
    const row = document.createElement("article");
    row.className = "archive-tools__queued-file";
    const position = textElement("span", String(index + 1).padStart(2, "0"), "archive-tools__queued-index");
    const copy = document.createElement("div");
    copy.className = "archive-tools__queued-copy";
    copy.append(
      textElement("strong", item.file.name),
      textElement("span", formatBytes(item.file.size)),
    );
    const controls = document.createElement("div");
    controls.className = "archive-tools__queued-controls";
    const earlier = button("↑", "move-file-earlier");
    earlier.dataset.fileId = item.id;
    earlier.title = "向前移动 ZIP 内的顺序";
    earlier.disabled = busy || index === 0;
    const later = button("↓", "move-file-later");
    later.dataset.fileId = item.id;
    later.title = "向后移动 ZIP 内的顺序";
    later.disabled = busy || index === queuedFiles.length - 1;
    const remove = button("×", "remove-file", "archive-tools__icon-button archive-tools__icon-button--danger");
    remove.dataset.fileId = item.id;
    remove.title = "从当前内存队列中移除";
    remove.disabled = busy;
    controls.append(earlier, later, remove);
    row.append(position, copy, controls);
    createFileList.append(row);
  }
}

function renderArchiveEntries(): void {
  entryList.replaceChildren();
  const archive = loadedArchive;
  const selected = selectedEntries();
  const selectedBytes = selected.reduce((total, entry) => total + entry.uncompressedSize, 0);
  const canPrepare = Boolean(archive && selected.length > 0 && selected.length <= ZIP_LIMITS.maxExtractionEntries && selectedBytes <= ZIP_LIMITS.maxExtractionBytes);
  chooseZipButton.disabled = busy;
  zipDropZone.dataset.disabled = String(busy);
  selectAllEntriesButton.disabled = busy || !archive;
  clearEntrySelectionButton.disabled = busy || !archive || selected.length === 0;
  prepareExtractionButton.disabled = busy || !canPrepare || outputs.length + selected.length > MAX_RESULT_ITEMS;
  clearArchiveButton.disabled = busy || !archive;

  if (!archive) {
    archiveSummary.textContent = "尚未选择 ZIP。读取前会限制条目数、声明解压大小和压缩比。";
    archiveState.textContent = "等待 ZIP";
    entrySummary.textContent = "未加载条目。";
    entryList.append(textElement("p", "选择 ZIP 后会先检查中央目录，再显示可选择的文件条目。", "archive-tools__empty archive-tools__empty--large"));
    return;
  }

  archiveSummary.textContent = `${archive.file.name} · ${formatBytes(archive.file.size)} · 中央目录 ${formatBytes(archive.centralDirectorySize)}`;
  archiveState.textContent = `${archive.entries.length} 个可提取条目`;
  entrySummary.textContent = selected.length === 0
    ? `尚未选择条目 · 声明总量 ${formatBytes(archive.totalUncompressedBytes)}`
    : `已选 ${selected.length} 项 · 将解压 ${formatBytes(selectedBytes)}`;

  for (const entry of archive.entries) {
    const row = document.createElement("label");
    row.className = "archive-tools__entry";
    row.dataset.selected = String(entry.selected);
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = entry.selected;
    checkbox.dataset.entryId = entry.id;
    checkbox.disabled = busy;
    const marker = textElement("span", entry.name.includes("/") ? "↳" : "□", "archive-tools__entry-mark");
    const copy = document.createElement("span");
    copy.className = "archive-tools__entry-copy";
    copy.append(
      textElement("strong", entry.name),
      textElement("small", `${formatBytes(entry.uncompressedSize)} · 压缩 ${formatBytes(entry.compressedSize)} · ${formatRatio(entry.compressedSize, entry.uncompressedSize)}`),
    );
    row.append(checkbox, marker, copy);
    entryList.append(row);
  }
}

function renderOutputs(): void {
  outputList.replaceChildren();
  outputCount.textContent = `${outputs.length} 个结果`;
  if (outputs.length === 0) {
    outputList.append(textElement("p", "没有待下载结果。创建 ZIP 或准备选中条目后会出现在这里。", "archive-tools__empty"));
    return;
  }
  for (const output of outputs) {
    const row = document.createElement("article");
    row.className = "archive-tools__output";
    const marker = textElement("span", output.kind === "ZIP 创建" ? "⌁" : "↓", "archive-tools__output-mark");
    const copy = document.createElement("div");
    copy.className = "archive-tools__output-copy";
    copy.append(
      textElement("strong", output.name),
      textElement("span", `${output.kind} · ${output.detail} · ${formatBytes(output.size)} · 仅内存中`),
    );
    const actions = document.createElement("div");
    actions.className = "archive-tools__output-actions";
    const download = button("下载", "download-output", "archive-tools__download-button");
    download.dataset.outputId = output.id;
    download.title = `下载 ${output.name}`;
    const remove = button("移除", "remove-output", "archive-tools__quiet-button");
    remove.dataset.outputId = output.id;
    remove.disabled = busy;
    actions.append(download, remove);
    row.append(marker, copy, actions);
    outputList.append(row);
  }
}

function render(): void {
  renderCreateQueue();
  renderArchiveEntries();
  renderOutputs();
}

function setBusy(nextBusy: boolean): void {
  busy = nextBusy;
  root.dataset.busy = String(nextBusy);
  render();
}

async function runBusy(label: string, operation: () => Promise<void>): Promise<void> {
  if (busy) {
    return;
  }
  setBusy(true);
  setStatus(label, "working");
  try {
    await operation();
  } catch (error) {
    setStatus(errorMessage(error), "error");
  } finally {
    setBusy(false);
  }
}

function validateFilesForCreate(files: File[]): { accepted: File[]; rejected: string[] } {
  const accepted: File[] = [];
  const rejected: string[] = [];
  let predictedBytes = totalQueuedBytes();
  let predictedCount = queuedFiles.length;
  for (const file of files) {
    if (!file.name || file.size === 0) {
      rejected.push(`${file.name || "未命名文件"}：文件为空或没有名称。`);
      continue;
    }
    if (file.size > MAX_CREATE_FILE_BYTES) {
      rejected.push(`${file.name}：超过单文件 ${formatBytes(MAX_CREATE_FILE_BYTES)} 上限。`);
      continue;
    }
    if (predictedCount >= MAX_CREATE_FILES) {
      rejected.push(`${file.name}：最多可压缩 ${MAX_CREATE_FILES} 个文件。`);
      continue;
    }
    if (predictedBytes + file.size > MAX_CREATE_TOTAL_BYTES) {
      rejected.push(`${file.name}：加入后会超过总计 ${formatBytes(MAX_CREATE_TOTAL_BYTES)} 上限。`);
      continue;
    }
    accepted.push(file);
    predictedBytes += file.size;
    predictedCount += 1;
  }
  return { accepted, rejected };
}

async function addFilesToQueue(files: File[]): Promise<void> {
  const { accepted, rejected } = validateFilesForCreate(files);
  if (accepted.length === 0) {
    setStatus(rejected[0] ?? "没有可加入的文件。", "error");
    return;
  }
  for (const file of accepted) {
    queuedFiles.push({ id: nextId("file"), file });
  }
  const rejectedNote = rejected.length > 0 ? `；拒绝 ${rejected.length} 个超限或无效文件` : "";
  setStatus(`已加入 ${accepted.length} 个文件${rejectedNote}。文件未上传。`, "success");
  render();
}

function moveQueuedFile(fileId: string, direction: -1 | 1): void {
  const index = queuedFiles.findIndex((item) => item.id === fileId);
  const targetIndex = index + direction;
  if (index < 0 || targetIndex < 0 || targetIndex >= queuedFiles.length) {
    return;
  }
  const [item] = queuedFiles.splice(index, 1);
  queuedFiles.splice(targetIndex, 0, item);
  setStatus("已更新 ZIP 内文件顺序；尚未创建或下载。", "success");
  render();
}

function removeQueuedFile(fileId: string): void {
  const index = queuedFiles.findIndex((item) => item.id === fileId);
  if (index < 0) {
    return;
  }
  const [item] = queuedFiles.splice(index, 1);
  setStatus(`已从内存队列中移除 ${item.file.name}。`, "ready");
  render();
}

function appendOutput(pendingOutput: PendingOutput): void {
  if (outputs.length >= MAX_RESULT_ITEMS) {
    throw new Error(`内存中最多暂存 ${MAX_RESULT_ITEMS} 个结果；请先下载或移除已有结果。`);
  }
  const url = URL.createObjectURL(pendingOutput.blob);
  outputs.unshift({
    id: nextId("output"),
    name: pendingOutput.name,
    kind: pendingOutput.kind,
    detail: pendingOutput.detail,
    size: pendingOutput.blob.size,
    url,
  });
}

async function createZip(): Promise<void> {
  if (queuedFiles.length === 0) {
    setStatus("先选择至少一个文件。", "error");
    return;
  }
  if (outputs.length >= MAX_RESULT_ITEMS) {
    setStatus(`内存中最多暂存 ${MAX_RESULT_ITEMS} 个结果；请先清理一个结果。`, "error");
    return;
  }
  await runBusy("正在在本机压缩文件；不会自动下载…", async () => {
    const archive = new JSZip();
    const usedNames = new Set<string>();
    for (const item of queuedFiles) {
      const entryName = uniqueName(normalizedCreateEntryName(item.file.name), usedNames);
      archive.file(entryName, item.file, { date: new Date(item.file.lastModified || Date.now()), createFolders: false });
    }
    const blob = await archive.generateAsync(
      {
        type: "blob",
        compression: "DEFLATE",
        compressionOptions: { level: 6 },
        streamFiles: false,
      },
      (metadata) => {
        setStatus(`正在在本机创建 ZIP：${Math.round(metadata.percent)}%…`, "working");
      },
    );
    if (blob.size === 0 || blob.size > MAX_CREATED_ZIP_BYTES) {
      throw new Error(`生成 ZIP 必须介于 1 B 和 ${formatBytes(MAX_CREATED_ZIP_BYTES)} 之间。`);
    }
    appendOutput({
      name: "ihub-archive.zip",
      kind: "ZIP 创建",
      detail: `${queuedFiles.length} 个文件`,
      blob,
    });
    setStatus("已在内存中创建 ZIP；请在结果区明确点击“下载”。", "success");
  });
}

function validateLoadedArchive(zip: JSZip, preflight: ReturnType<typeof inspectZipCentralDirectory>): LoadedEntry[] {
  const loadedFileObjects = Object.values(zip.files).filter((entry) => !entry.dir) as unknown as ZipObject[];
  if (loadedFileObjects.length !== preflight.entries.length) {
    throw new Error("JSZip 加载后的文件条目数与安全预检不一致。已拒绝该 ZIP。" );
  }
  let confirmedTotal = 0;
  const entries: LoadedEntry[] = [];
  for (const specification of preflight.entries) {
    const zipObject = zip.file(specification.name) as unknown as ZipObject | null;
    if (!zipObject || zipObject.dir || (zipObject.unsafeOriginalName && zipObject.unsafeOriginalName !== specification.name)) {
      throw new Error("ZIP 条目名称在加载后发生变化。已拒绝该 ZIP。" );
    }
    const data = zipObject._data;
    if (!data || data.compressedSize !== specification.compressedSize || data.uncompressedSize !== specification.uncompressedSize) {
      throw new Error("ZIP 条目大小在加载后与中央目录预检不一致。已拒绝该 ZIP。" );
    }
    if (
      specification.uncompressedSize > ZIP_LIMITS.maxEntryUncompressedBytes
      || specification.uncompressedSize / Math.max(specification.compressedSize, 1) > ZIP_LIMITS.maxCompressionRatio
    ) {
      throw new Error("ZIP 条目在加载后超过安全预算。" );
    }
    confirmedTotal += specification.uncompressedSize;
    if (confirmedTotal > ZIP_LIMITS.maxTotalUncompressedBytes) {
      throw new Error("ZIP 声明解压总量在加载后超过安全预算。" );
    }
    entries.push({
      id: nextId("entry"),
      name: specification.name,
      compressedSize: specification.compressedSize,
      uncompressedSize: specification.uncompressedSize,
      selected: false,
      zipObject,
    });
  }
  return entries;
}

async function loadZip(file: File): Promise<void> {
  if (!looksLikeZipFile(file)) {
    setStatus("请选择扩展名为 .zip 的压缩包。", "error");
    return;
  }
  if (file.size < 22 || file.size > ZIP_LIMITS.maxArchiveBytes) {
    setStatus(`ZIP 文件必须介于 22 B 和 ${formatBytes(ZIP_LIMITS.maxArchiveBytes)} 之间。`, "error");
    return;
  }
  await runBusy("正在先检查 ZIP 中央目录；不会解压或写入磁盘…", async () => {
    const bytes = await file.arrayBuffer();
    const preflight = inspectZipCentralDirectory(bytes);
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: false, createFolders: false });
    const entries = validateLoadedArchive(zip, preflight);
    loadedArchive = {
      file,
      zip,
      entries,
      totalUncompressedBytes: preflight.totalUncompressedBytes,
      centralDirectorySize: preflight.centralDirectorySize,
    };
    setStatus(`已检查 ${entries.length} 个 ZIP 条目。尚未解压；请勾选后明确准备结果。`, "success");
  });
}

async function prepareSelectedEntries(): Promise<void> {
  const archive = loadedArchive;
  const selected = selectedEntries();
  if (!archive || selected.length === 0) {
    setStatus("先勾选至少一个 ZIP 条目。", "error");
    return;
  }
  if (selected.length > ZIP_LIMITS.maxExtractionEntries) {
    setStatus(`一次最多准备 ${ZIP_LIMITS.maxExtractionEntries} 个条目。`, "error");
    return;
  }
  const declaredTotal = selected.reduce((total, entry) => total + entry.uncompressedSize, 0);
  if (declaredTotal > ZIP_LIMITS.maxExtractionBytes) {
    setStatus(`已选条目声明解压总量不能超过 ${formatBytes(ZIP_LIMITS.maxExtractionBytes)}。`, "error");
    return;
  }
  if (outputs.length + selected.length > MAX_RESULT_ITEMS) {
    setStatus(`内存中最多暂存 ${MAX_RESULT_ITEMS} 个结果；请先下载或移除已有结果。`, "error");
    return;
  }

  await runBusy(`正在逐项在本机解压 ${selected.length} 个条目；不会自动下载…`, async () => {
    const pending: PendingOutput[] = [];
    const usedNames = new Set<string>();
    let actualTotal = 0;
    for (const [index, entry] of selected.entries()) {
      setStatus(`正在解压 ${index + 1}/${selected.length}：${entry.name}`, "working");
      const blob = await entry.zipObject.async("blob");
      if (blob.size !== entry.uncompressedSize || blob.size > ZIP_LIMITS.maxEntryUncompressedBytes) {
        throw new Error(`条目 ${entry.name} 的实际解压大小与安全声明不一致。`);
      }
      actualTotal += blob.size;
      if (actualTotal > ZIP_LIMITS.maxExtractionBytes) {
        throw new Error(`实际解压总量超过 ${formatBytes(ZIP_LIMITS.maxExtractionBytes)}。`);
      }
      pending.push({
        name: uniqueName(downloadNameForZipEntry(entry.name), usedNames),
        kind: "解压条目",
        detail: entry.name,
        blob,
      });
    }
    for (const output of pending) {
      appendOutput(output);
    }
    setStatus(`已在内存中准备 ${pending.length} 个条目；请逐项明确点击“下载”。`, "success");
  });
}

function clearCreateQueue(): void {
  queuedFiles = [];
  setStatus("已清空待压缩文件；没有文件被写入磁盘。", "ready");
  render();
}

function clearArchive(): void {
  loadedArchive = null;
  setStatus("已从当前内存中移除 ZIP 与条目列表。", "ready");
  render();
}

function clearOutputs(): void {
  for (const output of outputs) {
    URL.revokeObjectURL(output.url);
  }
  outputs = [];
}

function removeOutput(outputId: string): void {
  const index = outputs.findIndex((output) => output.id === outputId);
  if (index < 0) {
    return;
  }
  const [output] = outputs.splice(index, 1);
  URL.revokeObjectURL(output.url);
  setStatus(`已从内存中移除 ${output.name}。`, "ready");
  render();
}

function downloadOutput(outputId: string): void {
  const output = outputs.find((candidate) => candidate.id === outputId);
  if (!output) {
    return;
  }
  const anchor = document.createElement("a");
  anchor.href = output.url;
  anchor.download = output.name;
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setStatus(`已按你的点击请求下载 ${output.name}。`, "success");
}

function routeDropToCreate(event: DragEvent): void {
  const files = event.dataTransfer?.files ? [...event.dataTransfer.files] : [];
  if (files.length > 0) {
    void addFilesToQueue(files);
  }
}

function routeDropToZip(event: DragEvent): void {
  const files = event.dataTransfer?.files ? [...event.dataTransfer.files] : [];
  if (files.length !== 1) {
    setStatus("一次只可读取一个 ZIP 文件。", "error");
    return;
  }
  void loadZip(files[0]);
}

function configureDropZone(
  zone: HTMLElement,
  openPicker: () => void,
  onDrop: (event: DragEvent) => void,
  canAccept: () => boolean,
): void {
  zone.addEventListener("click", (event) => {
    if (event.target instanceof HTMLButtonElement || !canAccept()) {
      return;
    }
    openPicker();
  });
  zone.addEventListener("keydown", (event) => {
    if ((event.key === "Enter" || event.key === " ") && canAccept()) {
      event.preventDefault();
      openPicker();
    }
  });
  zone.addEventListener("dragover", (event) => {
    if (!canAccept()) {
      return;
    }
    event.preventDefault();
    zone.dataset.dragging = "true";
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
  });
  zone.addEventListener("dragleave", (event) => {
    if (!zone.contains(event.relatedTarget as Node | null)) {
      delete zone.dataset.dragging;
    }
  });
  zone.addEventListener("drop", (event) => {
    event.preventDefault();
    delete zone.dataset.dragging;
    if (canAccept()) {
      onDrop(event);
    }
  });
}

chooseCreateFilesButton.addEventListener("click", () => {
  if (!busy && queuedFiles.length < MAX_CREATE_FILES) {
    createFileInput.click();
  }
});

createFileInput.addEventListener("change", () => {
  const files = createFileInput.files ? [...createFileInput.files] : [];
  createFileInput.value = "";
  if (files.length > 0) {
    void addFilesToQueue(files);
  }
});

configureDropZone(
  createDropZone,
  () => createFileInput.click(),
  routeDropToCreate,
  () => !busy && queuedFiles.length < MAX_CREATE_FILES,
);

createFileList.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-action]") : null;
  const fileId = target?.dataset.fileId;
  if (!target || !fileId || busy) {
    return;
  }
  if (target.dataset.action === "move-file-earlier") {
    moveQueuedFile(fileId, -1);
  } else if (target.dataset.action === "move-file-later") {
    moveQueuedFile(fileId, 1);
  } else if (target.dataset.action === "remove-file") {
    removeQueuedFile(fileId);
  }
});

createZipButton.addEventListener("click", () => {
  void createZip();
});

clearCreateFilesButton.addEventListener("click", () => {
  if (!busy) {
    clearCreateQueue();
  }
});

chooseZipButton.addEventListener("click", () => {
  if (!busy) {
    zipFileInput.click();
  }
});

zipFileInput.addEventListener("change", () => {
  const file = zipFileInput.files?.item(0) ?? null;
  zipFileInput.value = "";
  if (file) {
    void loadZip(file);
  }
});

configureDropZone(zipDropZone, () => zipFileInput.click(), routeDropToZip, () => !busy);

entryList.addEventListener("change", (event) => {
  const target = event.target instanceof HTMLInputElement ? event.target : null;
  if (!target || target.type !== "checkbox" || busy || !loadedArchive) {
    return;
  }
  const entry = loadedArchive.entries.find((candidate) => candidate.id === target.dataset.entryId);
  if (!entry) {
    return;
  }
  entry.selected = target.checked;
  renderArchiveEntries();
});

selectAllEntriesButton.addEventListener("click", () => {
  if (!loadedArchive || busy) {
    return;
  }
  let selectedCount = 0;
  let selectedBytes = 0;
  for (const entry of loadedArchive.entries) {
    if (selectedCount < ZIP_LIMITS.maxExtractionEntries && selectedBytes + entry.uncompressedSize <= ZIP_LIMITS.maxExtractionBytes) {
      entry.selected = true;
      selectedCount += 1;
      selectedBytes += entry.uncompressedSize;
    } else {
      entry.selected = false;
    }
  }
  setStatus(`已选择 ${selectedCount} 个在当前解压预算内的条目。`, "success");
  renderArchiveEntries();
});

clearEntrySelectionButton.addEventListener("click", () => {
  if (!loadedArchive || busy) {
    return;
  }
  for (const entry of loadedArchive.entries) {
    entry.selected = false;
  }
  setStatus("已取消所有 ZIP 条目选择。", "ready");
  renderArchiveEntries();
});

prepareExtractionButton.addEventListener("click", () => {
  void prepareSelectedEntries();
});

clearArchiveButton.addEventListener("click", () => {
  if (!busy) {
    clearArchive();
  }
});

outputList.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-action]") : null;
  const outputId = target?.dataset.outputId;
  if (!target || !outputId) {
    return;
  }
  if (target.dataset.action === "download-output") {
    downloadOutput(outputId);
  } else if (target.dataset.action === "remove-output" && !busy) {
    removeOutput(outputId);
  }
});

async function activate(context: PluginContext): Promise<void> {
  await context.commands.register(
    {
      id: "open-archive-tools",
      title: "Open Archive Tools",
      subtitle: "Create ZIP files or selectively extract entries from a ZIP you choose",
      keywords: ["zip", "archive", "extract", "compress", "unzip", "压缩", "解压", "归档", "文件"],
      execution: "frontend",
    },
    () => {
      createDropZone.focus();
      return { message: "Archive Tools is ready. Choose files or one ZIP to process locally.", close: false };
    },
  );
}

void bootstrapPlugin(PLUGIN_ID, activate, {
  bridge: previewBridge,
  onError(error) {
    setStatus(errorMessage(error), "error");
    console.error(error);
  },
}).then((nextRuntime) => {
  runtime = nextRuntime;
  setStatus(
    isPreview
      ? "浏览器预览已就绪：可选择和检查本地文件，但不会调用任何宿主能力。"
      : "本地归档工作台已就绪。选择文件或 ZIP 后再明确执行操作。",
    "ready",
  );
}).catch(() => {
  // bootstrapPlugin reports detailed failures through onError.
});

window.addEventListener("pagehide", () => {
  const activeRuntime = runtime;
  runtime = null;
  if (activeRuntime) {
    void Promise.resolve(activeRuntime.dispose()).catch(() => undefined);
  }
  clearOutputs();
  queuedFiles = [];
  loadedArchive = null;
});

render();
