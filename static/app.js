import {
  CROP_PRESETS,
  DEFAULT_MAX_FILE_BYTES,
  MIN_ZOOM,
  MAX_ZOOM,
  clamp,
  clampCropOffsets,
  computeSourceCropRect,
  computeFaceCropState,
  validateImageFile,
} from './crop-math.js';
import { buildZipBlob, dataUrlToUint8Array } from './zip-builder.js';

const DEFAULT_PRESET_ID = '7:6';
const MEDIAPIPE_BUNDLE_URL =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/vision_bundle.mjs';
const MEDIAPIPE_WASM_DIR =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/wasm';
const MEDIAPIPE_FACE_MODEL =
  'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';

// DOM elements
const themeToggle = document.getElementById('theme-toggle');
const dropzone = document.getElementById('dropzone');
const localPathBar = document.getElementById('local-path-bar');
const folderInput = document.getElementById('folder-input');
const browseBtn = document.getElementById('browse-btn');
const browserFolderInput = document.getElementById('browser-folder-input');
const scanBtn = document.getElementById('scan-btn');
const recursiveCheck = document.getElementById('recursive-check');
const outputSubfolderInput = document.getElementById('output-subfolder');
const jpegQualityInput = document.getElementById('jpeg-quality');
const jpegQualityVal = document.getElementById('jpeg-quality-val');
const manualFilesInput = document.getElementById('manual-files-input');

const progressWrap = document.getElementById('progress-wrap');
const progressLabel = document.getElementById('progress-label');
const progressPct = document.getElementById('progress-pct');
const progressFill = document.getElementById('progress-fill');

const statusBanner = document.getElementById('status-banner');
const engineStatus = document.getElementById('engine-status');
const engineStatusText = document.getElementById('engine-status-text');
const toastEl = document.getElementById('toast');

const step1 = document.getElementById('step-1');
const step2 = document.getElementById('step-2');
const step3 = document.getElementById('step-3');

const summaryBar = document.getElementById('summary-bar');
const statTotal = document.getElementById('stat-total');
const statFaces = document.getElementById('stat-faces');
const statNoFaces = document.getElementById('stat-nofaces');
const statSkipped = document.getElementById('stat-skipped');
const saveAllBtn = document.getElementById('save-all-btn');
const downloadZipBtn = document.getElementById('download-zip-btn');
const openOutputBtn = document.getElementById('open-output-btn');
const filterChips = Array.from(document.querySelectorAll('.filter-chip'));

const skippedPanel = document.getElementById('skipped-panel');
const skippedSummary = document.getElementById('skipped-summary');
const skippedList = document.getElementById('skipped-list');
const emptyState = document.getElementById('empty-state');
const resultsGrid = document.getElementById('results-grid');

// Dialog elements
const cropDialog = document.getElementById('crop-dialog');
const dialogTitle = document.getElementById('crop-dialog-title');
const dialogMeta = document.getElementById('crop-dialog-meta');
const dialogCloseBtn = document.getElementById('dialog-close-btn');
const dialogCancelBtn = document.getElementById('dialog-cancel-btn');
const dialogApplyBtn = document.getElementById('dialog-apply-btn');
const cropViewport = document.getElementById('crop-viewport');
const cropImage = document.getElementById('crop-image');
const faceBoxesLayer = document.getElementById('face-boxes-layer');
const cropGuide = document.getElementById('crop-guide');
const zoomSlider = document.getElementById('zoom-slider');
const zoomValue = document.getElementById('zoom-value');
const zoomOutBtn = document.getElementById('zoom-out-btn');
const zoomInBtn = document.getElementById('zoom-in-btn');
const presetSelect = document.getElementById('preset-select');
const guideToggle = document.getElementById('guide-toggle');
const facesToggle = document.getElementById('faces-toggle');
const refocusFaceBtn = document.getElementById('refocus-face-btn');
const resetCropBtn = document.getElementById('reset-crop-btn');
const dialogFaceSummary = document.getElementById('dialog-face-summary');

const exportCanvas = document.getElementById('export-canvas');

// App state
const state = {
  mode: 'browser', // 'local' (Python OpenCV) | 'browser' (100% client / GitHub Pages)
  browserDetector: null,
  browserDetectorPromise: null,
  dirHandle: null, // FileSystemDirectoryHandle in browser mode
  folder: '',
  outputFolder: '',
  savedOnce: false,
  activeFilter: 'all',
  items: [],
  skipped: [],
};

// Active modal editing state
const modalState = {
  itemId: null,
  presetId: DEFAULT_PRESET_ID,
  viewportWidth: 490,
  viewportHeight: 420,
  zoom: 1,
  offsetX: 0,
  offsetY: 0,
  dragging: false,
  pointerId: null,
  startX: 0,
  startY: 0,
  originOffsetX: 0,
  originOffsetY: 0,
};

let toastTimer = null;

function showToast(message) {
  toastEl.textContent = message;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 3200);
}

function setStatus(message, type = 'info') {
  if (!message) {
    statusBanner.classList.add('hidden');
    return;
  }
  statusBanner.textContent = message;
  statusBanner.className = `status-banner ${type}`;
}

function setProgress(visible, label = '', pct = 0) {
  progressWrap.classList.toggle('hidden', !visible);
  if (visible) {
    const safePct = clamp(Math.round(pct), 0, 100);
    progressLabel.textContent = label;
    progressPct.textContent = `${safePct}%`;
    progressFill.style.width = `${safePct}%`;
  }
}

function updateStepper() {
  const hasItems = state.items.length > 0;
  step1.className = hasItems ? 'step done' : 'step active';
  step2.className = !hasItems ? 'step' : state.savedOnce ? 'step done' : 'step active';
  step3.className = state.savedOnce ? 'step done' : hasItems ? 'step active' : 'step';
}

function getJpegQuality() {
  return clamp(parseFloat(jpegQualityInput.value) || 0.86, 0.5, 0.98);
}

function getViewportSizeForPreset(presetId) {
  const preset = CROP_PRESETS[presetId] || CROP_PRESETS[DEFAULT_PRESET_ID];
  if (preset.id === '7:6') return { width: 490, height: 420 };
  if (preset.id === '5:6') return { width: 350, height: 420 };
  return { width: 420, height: 420 };
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('No se pudo cargar la imagen.'));
    img.src = src;
  });
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Error leyendo el archivo.'));
    reader.readAsDataURL(file);
  });
}

function sanitizeStem(filename) {
  return (
    String(filename || 'foto')
      .replace(/\.[^.]+$/, '')
      .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
      .trim() || 'foto'
  );
}

/* ==================== Browser-side Face Detection (GitHub Pages mode) ==================== */

async function ensureBrowserFaceDetector() {
  if (state.browserDetector) return state.browserDetector;
  if (state.browserDetectorPromise) return state.browserDetectorPromise;

  state.browserDetectorPromise = (async () => {
    const vision = await import(MEDIAPIPE_BUNDLE_URL);
    const filesetResolver = await vision.FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_DIR);
    const detector = await vision.FaceDetector.createFromOptions(filesetResolver, {
      baseOptions: {
        modelAssetPath: MEDIAPIPE_FACE_MODEL,
      },
      runningMode: 'IMAGE',
      minDetectionConfidence: 0.45,
    });
    state.browserDetector = detector;
    return detector;
  })();

  return state.browserDetectorPromise;
}

async function detectFacesInBrowser(imgEl) {
  try {
    const detector = await ensureBrowserFaceDetector();
    const result = detector.detect(imgEl);
    const detections = result?.detections || [];
    const faces = detections
      .map((d) => {
        const box = d.boundingBox;
        if (!box) return null;
        return {
          x: Math.max(0, box.originX),
          y: Math.max(0, box.originY),
          width: box.width,
          height: box.height,
          score: d.categories?.[0]?.score ?? 0.85,
        };
      })
      .filter((f) => f && f.width > 0 && f.height > 0);

    faces.sort((a, b) => b.width * b.height * b.score - a.width * a.height * a.score);
    return faces;
  } catch (err) {
    console.warn('Detección facial en navegador no disponible:', err);
    return [];
  }
}

/* ==================== Client-side Canvas Export ==================== */

function exportCroppedDataUrl(imgEl, cropState, viewportWidth, viewportHeight, presetId) {
  const preset = CROP_PRESETS[presetId] || CROP_PRESETS[DEFAULT_PRESET_ID];
  const { sx, sy, sw, sh } = computeSourceCropRect({
    imageWidth: imgEl.naturalWidth,
    imageHeight: imgEl.naturalHeight,
    viewportWidth,
    viewportHeight,
    zoom: cropState.zoom,
    offsetX: cropState.offsetX,
    offsetY: cropState.offsetY,
  });

  exportCanvas.width = preset.outputWidth;
  exportCanvas.height = preset.outputHeight;
  const ctx = exportCanvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, preset.outputWidth, preset.outputHeight);
  ctx.drawImage(imgEl, sx, sy, sw, sh, 0, 0, preset.outputWidth, preset.outputHeight);

  return exportCanvas.toDataURL('image/jpeg', getJpegQuality());
}

function estimateDataUrlKb(dataUrl) {
  const base64 = dataUrl.split(',')[1] || '';
  const bytes = Math.floor((base64.length * 3) / 4);
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function updateSummary() {
  const total = state.items.length;
  const withFaces = state.items.filter((i) => i.faces.length > 0).length;
  const noFaces = total - withFaces;
  const skippedCount = state.skipped.length;

  statTotal.textContent = String(total);
  statFaces.textContent = String(withFaces);
  statNoFaces.textContent = String(noFaces);
  statSkipped.textContent = String(skippedCount);

  summaryBar.classList.toggle('hidden', total === 0 && skippedCount === 0);
  emptyState.classList.toggle('hidden', total > 0 || skippedCount > 0);

  const canSaveToFolder =
    total > 0 && ((state.mode === 'local' && Boolean(state.folder)) || Boolean(state.dirHandle));
  saveAllBtn.disabled = !canSaveToFolder;
  saveAllBtn.classList.toggle('hidden', state.mode === 'browser' && !state.dirHandle);

  downloadZipBtn.disabled = total === 0;
  openOutputBtn.classList.toggle(
    'hidden',
    state.mode !== 'local' || !state.savedOnce || !state.outputFolder
  );

  if (skippedCount > 0) {
    skippedPanel.classList.remove('hidden');
    skippedSummary.textContent = `Se omitieron ${skippedCount} archivo(s) por formato o tamaño`;
    skippedList.innerHTML = '';
    for (const s of state.skipped) {
      const li = document.createElement('li');
      li.textContent = `${s.filename}: ${s.reason}`;
      skippedList.appendChild(li);
    }
  } else {
    skippedPanel.classList.add('hidden');
  }

  updateStepper();
}

function getFilteredItems() {
  if (state.activeFilter === 'faces') return state.items.filter((i) => i.faces.length > 0);
  if (state.activeFilter === 'nofaces') return state.items.filter((i) => i.faces.length === 0);
  if (state.activeFilter === 'edited') return state.items.filter((i) => i.manualEdited);
  return state.items;
}

function renderGrid() {
  resultsGrid.innerHTML = '';
  const visible = getFilteredItems();

  for (const item of visible) {
    const preset = CROP_PRESETS[item.presetId] || CROP_PRESETS[DEFAULT_PRESET_ID];
    const card = document.createElement('article');
    card.className = 'photo-card';
    card.dataset.id = item.id;

    const previewWrap = document.createElement('div');
    previewWrap.className = 'card-preview-wrap';
    previewWrap.style.aspectRatio = `${preset.outputWidth} / ${preset.outputHeight}`;
    previewWrap.addEventListener('click', () => openCropModal(item.id));

    const img = document.createElement('img');
    img.src = item.dataUrl;
    img.alt = `Recorte ${preset.outputWidth}×${preset.outputHeight} de ${item.filename}`;
    previewWrap.appendChild(img);

    const hoverHint = document.createElement('div');
    hoverHint.className = 'preview-hover-hint';
    hoverHint.textContent = '✂️ Clic para ajustar encuadre';
    previewWrap.appendChild(hoverHint);

    const badge = document.createElement('span');
    badge.className = `face-badge ${item.faces.length > 0 ? 'detected' : 'none'}`;
    badge.textContent =
      item.faces.length === 1
        ? '1 rostro'
        : item.faces.length > 1
        ? `${item.faces.length} rostros`
        : 'Sin rostro';
    previewWrap.appendChild(badge);

    if (item.manualEdited) {
      const edited = document.createElement('span');
      edited.className = 'edited-badge';
      edited.textContent = 'Ajustada';
      previewWrap.appendChild(edited);
    }

    const body = document.createElement('div');
    body.className = 'card-body';

    const title = document.createElement('h3');
    title.className = 'card-title';
    title.title = item.filename;
    title.textContent = item.filename;

    const meta = document.createElement('div');
    meta.className = 'card-meta';
    meta.innerHTML = `<span>${item.width}×${item.height} → <strong>${preset.outputWidth}×${preset.outputHeight}</strong></span><span class="mono">${estimateDataUrlKb(item.dataUrl)}</span>`;

    const actions = document.createElement('div');
    actions.className = 'card-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn btn-soft btn-sm';
    editBtn.textContent = '✂️ Ajustar';
    editBtn.addEventListener('click', () => openCropModal(item.id));

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'btn btn-ghost btn-sm';
    dlBtn.textContent = '⬇ Descargar';
    dlBtn.addEventListener('click', () => downloadSingleItem(item));

    actions.append(editBtn, dlBtn);
    body.append(title, meta, actions);
    card.append(previewWrap, body);
    resultsGrid.appendChild(card);
  }
}

function downloadSingleItem(item) {
  const preset = CROP_PRESETS[item.presetId] || CROP_PRESETS[DEFAULT_PRESET_ID];
  const baseName = sanitizeStem(item.filename);
  const a = document.createElement('a');
  a.href = item.dataUrl;
  a.download = `${baseName}_${preset.outputWidth}x${preset.outputHeight}.jpg`;
  a.click();
  showToast(`Descargada ${baseName}_${preset.outputWidth}x${preset.outputHeight}.jpg`);
}

function downloadAllAsZip() {
  if (state.items.length === 0) return;
  const usedNames = new Set();
  const zipEntries = state.items.map((item) => {
    const preset = CROP_PRESETS[item.presetId] || CROP_PRESETS[DEFAULT_PRESET_ID];
    const stem = sanitizeStem(item.filename);
    let candidate = `${stem}_${preset.outputWidth}x${preset.outputHeight}.jpg`;
    let n = 2;
    while (usedNames.has(candidate.toLowerCase())) {
      candidate = `${stem}_${n}_${preset.outputWidth}x${preset.outputHeight}.jpg`;
      n++;
    }
    usedNames.add(candidate.toLowerCase());
    return { name: candidate, data: dataUrlToUint8Array(item.dataUrl) };
  });

  const blob = buildZipBlob(zipEntries);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${outputSubfolderInput.value.trim() || 'recortadas_700x600'}.zip`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);

  state.savedOnce = true;
  updateSummary();
  showToast(`✓ ZIP descargado con ${zipEntries.length} fotos de 700×600 px`);
}

async function processScannedItem(raw) {
  const imgEl = raw.imgEl || (await loadImageElement(raw.imageUrl));
  const presetId = DEFAULT_PRESET_ID;
  const vp = getViewportSizeForPreset(presetId);

  const autoCrop = computeFaceCropState({
    imageWidth: imgEl.naturalWidth,
    imageHeight: imgEl.naturalHeight,
    viewportWidth: vp.width,
    viewportHeight: vp.height,
    faces: raw.faces || [],
  });

  const dataUrl = exportCroppedDataUrl(imgEl, autoCrop, vp.width, vp.height, presetId);

  return {
    id: raw.id,
    filename: raw.filename,
    width: imgEl.naturalWidth,
    height: imgEl.naturalHeight,
    faces: raw.faces || [],
    imageUrl: raw.imageUrl,
    imgEl,
    presetId,
    viewportWidth: vp.width,
    viewportHeight: vp.height,
    crop: { zoom: autoCrop.zoom, offsetX: autoCrop.offsetX, offsetY: autoCrop.offsetY },
    dataUrl,
    manualEdited: false,
  };
}

/* ==================== Local Server Folder Scan ==================== */

async function scanFolder() {
  const folder = folderInput.value.trim();
  if (!folder) {
    setStatus('Indica una ruta de carpeta o pulsa "Elegir carpeta…".', 'error');
    return;
  }

  scanBtn.disabled = true;
  browseBtn.disabled = true;
  state.savedOnce = false;
  setStatus('');
  setProgress(true, 'Buscando fotos y detectando rostros…', 15);

  try {
    const res = await fetch('./api/scan-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        folder,
        recursive: recursiveCheck.checked,
        outputSubfolder: outputSubfolderInput.value.trim() || 'recortadas_700x600',
        maxFileMb: DEFAULT_MAX_FILE_BYTES / (1024 * 1024),
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Error analizando la carpeta.');
    }

    state.folder = data.folder;
    state.outputFolder = data.outputFolder;
    state.skipped = data.skipped || [];
    state.items = [];

    const total = (data.items || []).length;
    for (let idx = 0; idx < total; idx++) {
      const pct = 25 + ((idx + 1) / Math.max(1, total)) * 75;
      setProgress(true, `Recortando foto ${idx + 1} de ${total} a 700×600 px…`, pct);
      const processed = await processScannedItem(data.items[idx]);
      state.items.push(processed);
    }

    setProgress(false);
    updateSummary();
    renderGrid();

    if (total === 0) {
      setStatus('No se encontraron imágenes JPG, PNG o WebP válidas en esa carpeta.', 'error');
    } else {
      setStatus(
        `¡Listo! Se procesaron ${total} ${total === 1 ? 'foto' : 'fotos'} en 700×600 px. Haz clic en cualquiera para retocarla o guarda el lote.`,
        'success'
      );
    }
  } catch (err) {
    setProgress(false);
    setStatus(err.message || 'Ocurrió un error inesperado.', 'error');
  } finally {
    scanBtn.disabled = false;
    browseBtn.disabled = false;
  }
}

/* ==================== Browser Folder & File Processing ==================== */

async function collectFilesFromDirHandle(dirHandle, recursive, ignoredSubfolder) {
  const files = [];
  for await (const [name, handle] of dirHandle.entries()) {
    if (handle.kind === 'file') {
      files.push(await handle.getFile());
    } else if (handle.kind === 'directory' && recursive && name !== ignoredSubfolder) {
      const nested = await collectFilesFromDirHandle(handle, recursive, ignoredSubfolder);
      files.push(...nested);
    }
  }
  return files;
}

async function processBrowserFiles(fileList, { replaceBatch = false } = {}) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  const ignoredSub = outputSubfolderInput.value.trim() || 'recortadas_700x600';
  const filteredFiles = files.filter((f) => {
    const rel = f.webkitRelativePath || '';
    if (rel && rel.split('/').includes(ignoredSub)) return false;
    return true;
  });

  if (replaceBatch) {
    state.items = [];
    state.skipped = [];
    state.savedOnce = false;
  }

  setStatus('');
  setProgress(true, `Preparando detección facial para ${filteredFiles.length} archivo(s)…`, 8);

  if (state.mode === 'browser') {
    await ensureBrowserFaceDetector().catch(() => {});
  }

  for (let i = 0; i < filteredFiles.length; i++) {
    const file = filteredFiles[i];
    const pct = 10 + ((i + 1) / Math.max(1, filteredFiles.length)) * 90;
    setProgress(true, `Analizando ${file.name} (${i + 1}/${filteredFiles.length})…`, pct);

    const validation = validateImageFile(file, DEFAULT_MAX_FILE_BYTES);
    if (!validation.valid) {
      // Ignore non-image system files silently when scanning folders, but report SVG or unsupported images
      const ext = (file.name.toLowerCase().match(/(\.[a-z0-9]+)$/) || [])[1] || '';
      const looksLikeImage =
        (file.type && file.type.startsWith('image/')) ||
        ['.svg', '.gif', '.bmp', '.tiff', '.tif', '.heic', '.ico', '.avif'].includes(ext);
      if (!replaceBatch || looksLikeImage) {
        state.skipped.push({ filename: file.name, reason: validation.reason });
      }
      continue;
    }

    try {
      const srcDataUrl = await readFileAsDataUrl(file);
      const imgEl = await loadImageElement(srcDataUrl);
      let faces = [];

      if (state.mode === 'local') {
        const detectRes = await fetch('./api/detect-image', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dataUrl: srcDataUrl }),
        });
        const detectData = await detectRes.json();
        if (detectRes.ok) faces = detectData.faces || [];
      } else {
        faces = await detectFacesInBrowser(imgEl);
      }

      const processed = await processScannedItem({
        id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        filename: file.name,
        faces,
        imageUrl: srcDataUrl,
        imgEl,
      });
      state.items.push(processed);
    } catch (err) {
      state.skipped.push({ filename: file.name, reason: err.message });
    }
  }

  manualFilesInput.value = '';
  browserFolderInput.value = '';
  setProgress(false);
  updateSummary();
  renderGrid();

  if (state.items.length === 0) {
    setStatus('No se encontraron imágenes JPG, PNG o WebP válidas.', 'error');
  } else {
    setStatus(
      `¡Listo! ${state.items.length} foto(s) recortadas a 700×600 px. Puedes ajustar cualquiera o descargar el lote.`,
      'success'
    );
  }
}

async function saveAllCropped() {
  if (state.items.length === 0) return;

  // Browser File System Access direct save (Chrome/Edge in GitHub Pages)
  if (state.mode === 'browser' && state.dirHandle) {
    saveAllBtn.disabled = true;
    const subName =
      (outputSubfolderInput.value.trim() || 'recortadas_700x600').replace(
        /[<>:"/\\|?*\x00-\x1f]+/g,
        '_'
      ) || 'recortadas_700x600';

    try {
      setProgress(true, `Guardando en ${subName}/…`, 40);
      const outDir = await state.dirHandle.getDirectoryHandle(subName, { create: true });
      const usedNames = new Set();

      for (let i = 0; i < state.items.length; i++) {
        const item = state.items[i];
        const preset = CROP_PRESETS[item.presetId] || CROP_PRESETS[DEFAULT_PRESET_ID];
        const stem = sanitizeStem(item.filename);
        let candidate = `${stem}_${preset.outputWidth}x${preset.outputHeight}.jpg`;
        let n = 2;
        while (usedNames.has(candidate.toLowerCase())) {
          candidate = `${stem}_${n}_${preset.outputWidth}x${preset.outputHeight}.jpg`;
          n++;
        }
        usedNames.add(candidate.toLowerCase());

        const fileHandle = await outDir.getFileHandle(candidate, { create: true });
        const writable = await fileHandle.createWritable();
        await writable.write(dataUrlToUint8Array(item.dataUrl));
        await writable.close();
        setProgress(true, `Guardando ${i + 1} de ${state.items.length}…`, ((i + 1) / state.items.length) * 100);
      }

      state.savedOnce = true;
      setProgress(false);
      updateSummary();
      setStatus(`¡Guardadas ${state.items.length} fotos en la subcarpeta "${subName}"!`, 'success');
      showToast(`✓ ${state.items.length} fotos guardadas en ${subName}/`);
    } catch (err) {
      setProgress(false);
      setStatus(`No se pudo escribir en la carpeta (${err.message}). Puedes usar "Descargar todas (.zip)".`, 'error');
    } finally {
      saveAllBtn.disabled = false;
    }
    return;
  }

  // Local Python server batch save
  if (!state.folder) return;
  saveAllBtn.disabled = true;
  setProgress(true, `Guardando ${state.items.length} fotos en disco…`, 70);

  try {
    const res = await fetch('./api/save-cropped', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        folder: state.folder,
        outputSubfolder: outputSubfolderInput.value.trim() || 'recortadas_700x600',
        items: state.items.map((item) => ({
          filename: item.filename,
          dataUrl: item.dataUrl,
        })),
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'No se pudieron guardar las imágenes.');
    }

    state.outputFolder = data.outputFolder;
    state.savedOnce = true;
    setProgress(false);
    updateSummary();
    setStatus(
      `¡Guardadas ${data.savedCount} fotos de 700×600 px en ${data.outputFolder}!`,
      'success'
    );
    showToast(`✓ ${data.savedCount} fotos guardadas`);
  } catch (err) {
    setProgress(false);
    setStatus(err.message || 'Error al guardar.', 'error');
  } finally {
    saveAllBtn.disabled = false;
  }
}

/* ==================== Native <dialog> Crop Modal ==================== */

function getActiveModalItem() {
  return state.items.find((i) => i.id === modalState.itemId) || null;
}

function applyModalViewportPreset(presetId, { autoRefocus = false } = {}) {
  const item = getActiveModalItem();
  if (!item) return;

  modalState.presetId = presetId;
  const vp = getViewportSizeForPreset(presetId);
  modalState.viewportWidth = vp.width;
  modalState.viewportHeight = vp.height;

  cropViewport.style.width = `${vp.width}px`;
  cropViewport.style.height = `${vp.height}px`;

  if (autoRefocus) {
    const autoCrop = computeFaceCropState({
      imageWidth: item.imgEl.naturalWidth,
      imageHeight: item.imgEl.naturalHeight,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
      faces: item.faces,
    });
    modalState.zoom = autoCrop.zoom;
    modalState.offsetX = autoCrop.offsetX;
    modalState.offsetY = autoCrop.offsetY;
  }

  renderModalStage();
}

function renderModalStage() {
  const item = getActiveModalItem();
  if (!item) return;

  const clamped = clampCropOffsets({
    imageWidth: item.imgEl.naturalWidth,
    imageHeight: item.imgEl.naturalHeight,
    viewportWidth: modalState.viewportWidth,
    viewportHeight: modalState.viewportHeight,
    zoom: modalState.zoom,
    offsetX: modalState.offsetX,
    offsetY: modalState.offsetY,
  });

  modalState.zoom = clamped.zoom;
  modalState.offsetX = clamped.offsetX;
  modalState.offsetY = clamped.offsetY;

  zoomSlider.value = clamped.zoom.toFixed(2);
  zoomValue.textContent = `${clamped.zoom.toFixed(2)}×`;

  cropImage.style.width = `${clamped.renderedWidth}px`;
  cropImage.style.height = `${clamped.renderedHeight}px`;
  cropImage.style.transform = `translate(-50%, -50%) translate(${clamped.offsetX}px, ${clamped.offsetY}px)`;

  faceBoxesLayer.innerHTML = '';
  if (facesToggle.checked && item.faces.length > 0) {
    const imgLeft = modalState.viewportWidth / 2 + clamped.offsetX - clamped.renderedWidth / 2;
    const imgTop = modalState.viewportHeight / 2 + clamped.offsetY - clamped.renderedHeight / 2;

    for (const face of item.faces) {
      const box = document.createElement('div');
      box.className = 'face-box-marker';
      box.style.left = `${imgLeft + face.x * clamped.scale}px`;
      box.style.top = `${imgTop + face.y * clamped.scale}px`;
      box.style.width = `${face.width * clamped.scale}px`;
      box.style.height = `${face.height * clamped.scale}px`;
      faceBoxesLayer.appendChild(box);
    }
  }

  cropGuide.classList.toggle('hidden', !guideToggle.checked);
}

function openCropModal(itemId) {
  const item = state.items.find((i) => i.id === itemId);
  if (!item) return;

  modalState.itemId = item.id;
  modalState.presetId = item.presetId;
  modalState.viewportWidth = item.viewportWidth;
  modalState.viewportHeight = item.viewportHeight;
  modalState.zoom = item.crop.zoom;
  modalState.offsetX = item.crop.offsetX;
  modalState.offsetY = item.crop.offsetY;

  dialogTitle.textContent = item.filename;
  dialogMeta.textContent = `Original: ${item.width}×${item.height} px`;
  presetSelect.value = item.presetId;
  cropImage.src = item.imageUrl;

  if (item.faces.length > 0) {
    const scores = item.faces.map((f) => `${Math.round((f.score || 0) * 100)}%`).join(', ');
    dialogFaceSummary.textContent = `Se detectaron ${item.faces.length} rostro(s) (confianza: ${scores}). El recorte siempre llena todo el cuadro sin bordes vacíos.`;
  } else {
    dialogFaceSummary.textContent = 'No se detectaron rostros automáticamente. Arrastra la imagen o usa el zoom para encuadrar a tu gusto.';
  }

  cropViewport.style.width = `${modalState.viewportWidth}px`;
  cropViewport.style.height = `${modalState.viewportHeight}px`;
  renderModalStage();
  cropDialog.showModal();
}

function closeCropModal() {
  if (cropDialog.open) cropDialog.close();
  modalState.itemId = null;
}

function commitModalCrop() {
  const item = getActiveModalItem();
  if (!item) return;

  item.presetId = modalState.presetId;
  item.viewportWidth = modalState.viewportWidth;
  item.viewportHeight = modalState.viewportHeight;
  item.crop = {
    zoom: modalState.zoom,
    offsetX: modalState.offsetX,
    offsetY: modalState.offsetY,
  };
  item.dataUrl = exportCroppedDataUrl(
    item.imgEl,
    item.crop,
    item.viewportWidth,
    item.viewportHeight,
    item.presetId
  );
  item.manualEdited = true;

  closeCropModal();
  renderGrid();
  showToast('✓ Recorte actualizado');
}

// Pointer Events drag (touch-action: none + setPointerCapture)
cropViewport.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  modalState.dragging = true;
  modalState.pointerId = e.pointerId;
  modalState.startX = e.clientX;
  modalState.startY = e.clientY;
  modalState.originOffsetX = modalState.offsetX;
  modalState.originOffsetY = modalState.offsetY;
  cropViewport.classList.add('dragging');
  cropViewport.setPointerCapture(e.pointerId);
});

cropViewport.addEventListener('pointermove', (e) => {
  if (!modalState.dragging || e.pointerId !== modalState.pointerId) return;
  modalState.offsetX = modalState.originOffsetX + (e.clientX - modalState.startX);
  modalState.offsetY = modalState.originOffsetY + (e.clientY - modalState.startY);
  renderModalStage();
});

function endDrag(e) {
  if (!modalState.dragging || e.pointerId !== modalState.pointerId) return;
  modalState.dragging = false;
  modalState.pointerId = null;
  cropViewport.classList.remove('dragging');
  if (cropViewport.hasPointerCapture(e.pointerId)) {
    cropViewport.releasePointerCapture(e.pointerId);
  }
}

cropViewport.addEventListener('pointerup', endDrag);
cropViewport.addEventListener('pointercancel', endDrag);

cropViewport.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    const delta = -Math.sign(e.deltaY) * 0.08;
    modalState.zoom = clamp(modalState.zoom + delta, MIN_ZOOM, MAX_ZOOM);
    renderModalStage();
  },
  { passive: false }
);

zoomSlider.addEventListener('input', () => {
  modalState.zoom = clamp(parseFloat(zoomSlider.value), MIN_ZOOM, MAX_ZOOM);
  renderModalStage();
});

zoomOutBtn.addEventListener('click', () => {
  modalState.zoom = clamp(modalState.zoom - 0.15, MIN_ZOOM, MAX_ZOOM);
  renderModalStage();
});

zoomInBtn.addEventListener('click', () => {
  modalState.zoom = clamp(modalState.zoom + 0.15, MIN_ZOOM, MAX_ZOOM);
  renderModalStage();
});

presetSelect.addEventListener('change', () => {
  applyModalViewportPreset(presetSelect.value, { autoRefocus: true });
});

guideToggle.addEventListener('change', renderModalStage);
facesToggle.addEventListener('change', renderModalStage);

refocusFaceBtn.addEventListener('click', () => {
  applyModalViewportPreset(modalState.presetId, { autoRefocus: true });
});

resetCropBtn.addEventListener('click', () => {
  modalState.zoom = 1;
  modalState.offsetX = 0;
  modalState.offsetY = 0;
  renderModalStage();
});

dialogCloseBtn.addEventListener('click', closeCropModal);
dialogCancelBtn.addEventListener('click', closeCropModal);
dialogApplyBtn.addEventListener('click', commitModalCrop);

// Drag & Drop support on hero card
['dragenter', 'dragover'].forEach((evt) => {
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.add('drag-over');
  });
});

['dragleave', 'drop'].forEach((evt) => {
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-over');
  });
});

dropzone.addEventListener('drop', (e) => {
  const files = e.dataTransfer?.files;
  if (files && files.length > 0) {
    processBrowserFiles(files, { replaceBatch: false });
  }
});

// Filter chips
filterChips.forEach((chip) => {
  chip.addEventListener('click', () => {
    state.activeFilter = chip.dataset.filter || 'all';
    filterChips.forEach((c) => c.classList.toggle('active', c === chip));
    renderGrid();
  });
});

// Theme toggle
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  themeToggle.textContent = theme === 'dark' ? '☀️' : '🌙';
  localStorage.setItem('caracrop-theme', theme);
}

applyTheme(localStorage.getItem('caracrop-theme') || 'light');
themeToggle.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
});

// Toolbar actions
browseBtn.addEventListener('click', async () => {
  if (state.mode === 'local') {
    browseBtn.disabled = true;
    try {
      const res = await fetch('./api/browse-folder', { method: 'POST' });
      const data = await res.json();
      if (data.folder) {
        folderInput.value = data.folder;
        await scanFolder();
      }
    } catch {
      setStatus('No se pudo abrir el selector nativo. Puedes pegar la ruta manualmente.', 'error');
    } finally {
      browseBtn.disabled = false;
    }
    return;
  }

  // Online / GitHub Pages mode: use File System Access API if available, else webkitdirectory
  if (typeof window.showDirectoryPicker === 'function') {
    try {
      const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
      state.dirHandle = dirHandle;
      const ignoredSub = outputSubfolderInput.value.trim() || 'recortadas_700x600';
      const files = await collectFilesFromDirHandle(
        dirHandle,
        recursiveCheck.checked,
        ignoredSub
      );
      await processBrowserFiles(files, { replaceBatch: true });
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        browserFolderInput.click();
      }
    }
  } else {
    browserFolderInput.click();
  }
});

browserFolderInput.addEventListener('change', (e) => {
  state.dirHandle = null;
  processBrowserFiles(e.target.files, { replaceBatch: true });
});

scanBtn.addEventListener('click', scanFolder);
folderInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') scanFolder();
});

jpegQualityInput.addEventListener('input', () => {
  jpegQualityVal.textContent = `${Math.round(getJpegQuality() * 100)}%`;
  for (const item of state.items) {
    item.dataUrl = exportCroppedDataUrl(
      item.imgEl,
      item.crop,
      item.viewportWidth,
      item.viewportHeight,
      item.presetId
    );
  }
  if (state.items.length > 0) renderGrid();
});

manualFilesInput.addEventListener('change', (e) =>
  processBrowserFiles(e.target.files, { replaceBatch: false })
);
saveAllBtn.addEventListener('click', saveAllCropped);
downloadZipBtn.addEventListener('click', downloadAllAsZip);

openOutputBtn.addEventListener('click', async () => {
  if (!state.outputFolder) return;
  await fetch('./api/open-folder', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folder: state.outputFolder }),
  });
});

// Boot: auto-detect Local Python server vs Online (GitHub Pages) mode
(async () => {
  const isLocalHost =
    window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';

  if (isLocalHost) {
    try {
      const res = await fetch('./api/health');
      const data = await res.json();
      if (res.ok && data.ok && data.modelReady) {
        state.mode = 'local';
        engineStatus.classList.add('ready');
        engineStatusText.textContent = 'Detector local listo (OpenCV YuNet)';
        return;
      }
    } catch {
      // Fall through to 100% browser mode
    }
  }

  // Online / GitHub Pages mode
  state.mode = 'browser';
  localPathBar.classList.add('hidden');
  engineStatusText.textContent = 'Cargando detector en navegador…';

  try {
    await ensureBrowserFaceDetector();
    engineStatus.classList.add('ready');
    engineStatusText.textContent = 'Detector online listo (100% privado)';
  } catch {
    engineStatus.classList.add('error');
    engineStatusText.textContent = 'Modo recorte manual (sin detector)';
  }
})();
