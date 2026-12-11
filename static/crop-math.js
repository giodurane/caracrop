/**
 * client-photo-crop: pure client-side math & validation utilities (zero dependencies).
 * Shared between browser UI and Node unit tests.
 */

export const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export const ALLOWED_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
]);

export const DEFAULT_MAX_FILE_BYTES = 15 * 1024 * 1024; // 15 MB
export const MIN_ZOOM = 1;
export const MAX_ZOOM = 3;

export const CROP_PRESETS = {
  '6:7': {
    id: '6:7',
    label: '600×700 (6:7 Rostros)',
    outputWidth: 600,
    outputHeight: 700,
    aspectRatio: 6 / 7,
  },
  '5:6': {
    id: '5:6',
    label: '300×360 (5:6 Retrato)',
    outputWidth: 300,
    outputHeight: 360,
    aspectRatio: 5 / 6,
  },
  '1:1': {
    id: '1:1',
    label: '600×600 (1:1 Avatar)',
    outputWidth: 600,
    outputHeight: 600,
    aspectRatio: 1,
  },
};

export function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  if (min > max) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Validates file format (JPG/PNG/WebP, rejecting SVG) and maximum size.
 * @param {{ name?: string, type?: string, size?: number }} file
 * @param {number} [maxBytes]
 * @returns {{ valid: boolean, reason?: string }}
 */
export function validateImageFile(file, maxBytes = DEFAULT_MAX_FILE_BYTES) {
  if (!file || typeof file !== 'object') {
    return { valid: false, reason: 'Archivo inválido.' };
  }

  const name = String(file.name || '').trim();
  const type = String(file.type || '').trim().toLowerCase();
  const extMatch = name.toLowerCase().match(/(\.[a-z0-9]+)$/);
  const ext = extMatch ? extMatch[1] : '';

  if (type === 'image/svg+xml' || ext === '.svg') {
    return { valid: false, reason: 'Formato SVG no permitido por seguridad.' };
  }

  const mimeOk = type ? ALLOWED_MIME_TYPES.has(type) : false;
  const extOk = ext ? ALLOWED_EXTENSIONS.has(ext) : false;

  if (type && !mimeOk) {
    return { valid: false, reason: `Formato no soportado (${type}). Usa JPG, PNG o WebP.` };
  }
  if (!type && !extOk) {
    return { valid: false, reason: 'Extensión no soportada. Usa JPG, PNG o WebP.' };
  }
  if (ext && !extOk) {
    return { valid: false, reason: `Extensión no soportada (${ext}). Usa JPG, PNG o WebP.` };
  }

  const size = Number(file.size);
  if (!Number.isFinite(size) || size <= 0) {
    return { valid: false, reason: 'El archivo está vacío o corrupto.' };
  }
  if (size > maxBytes) {
    const mb = (maxBytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '');
    return { valid: false, reason: `El archivo supera el límite de ${mb} MB.` };
  }

  return { valid: true };
}

/**
 * Computes cover scale and clamps crop offsets so the image always covers
 * the viewport completely with zero empty borders.
 *
 * @param {{
 *   imageWidth: number,
 *   imageHeight: number,
 *   viewportWidth: number,
 *   viewportHeight: number,
 *   zoom?: number,
 *   offsetX?: number,
 *   offsetY?: number,
 *   minZoom?: number,
 *   maxZoom?: number,
 * }} params
 */
export function clampCropOffsets({
  imageWidth,
  imageHeight,
  viewportWidth,
  viewportHeight,
  zoom = 1,
  offsetX = 0,
  offsetY = 0,
  minZoom = MIN_ZOOM,
  maxZoom = MAX_ZOOM,
}) {
  if (
    !Number.isFinite(imageWidth) || imageWidth <= 0 ||
    !Number.isFinite(imageHeight) || imageHeight <= 0 ||
    !Number.isFinite(viewportWidth) || viewportWidth <= 0 ||
    !Number.isFinite(viewportHeight) || viewportHeight <= 0
  ) {
    throw new RangeError('Image and viewport dimensions must be positive finite numbers.');
  }

  const safeZoom = clamp(Number(zoom), Math.max(1, minZoom), Math.max(1, maxZoom));
  const baseScale = Math.max(viewportWidth / imageWidth, viewportHeight / imageHeight);
  const scale = baseScale * safeZoom;

  const renderedWidth = imageWidth * scale;
  const renderedHeight = imageHeight * scale;

  const maxOffsetX = Math.max(0, (renderedWidth - viewportWidth) / 2);
  const maxOffsetY = Math.max(0, (renderedHeight - viewportHeight) / 2);

  const clampedX = clamp(Number(offsetX) || 0, -maxOffsetX, maxOffsetX) || 0;
  const clampedY = clamp(Number(offsetY) || 0, -maxOffsetY, maxOffsetY) || 0;

  return {
    zoom: safeZoom,
    baseScale,
    scale,
    renderedWidth,
    renderedHeight,
    maxOffsetX,
    maxOffsetY,
    offsetX: clampedX,
    offsetY: clampedY,
  };
}

/**
 * Maps clamped viewport state to the exact source rectangle in natural image pixels
 * for drawing onto an offscreen export <canvas>.
 */
export function computeSourceCropRect({
  imageWidth,
  imageHeight,
  viewportWidth,
  viewportHeight,
  zoom = 1,
  offsetX = 0,
  offsetY = 0,
}) {
  const clamped = clampCropOffsets({
    imageWidth,
    imageHeight,
    viewportWidth,
    viewportHeight,
    zoom,
    offsetX,
    offsetY,
  });

  const imgLeft = viewportWidth / 2 + clamped.offsetX - clamped.renderedWidth / 2;
  const imgTop = viewportHeight / 2 + clamped.offsetY - clamped.renderedHeight / 2;

  const sw = Math.min(imageWidth, viewportWidth / clamped.scale);
  const sh = Math.min(imageHeight, viewportHeight / clamped.scale);
  const sx = clamp(-imgLeft / clamped.scale, 0, Math.max(0, imageWidth - sw));
  const sy = clamp(-imgTop / clamped.scale, 0, Math.max(0, imageHeight - sh));

  return { sx, sy, sw, sh, clamped };
}

/**
 * Computes optimal zoom and clamped offsets to automatically focus detected faces
 * inside the target viewport (e.g., 600×700).
 *
 * @param {{
 *   imageWidth: number,
 *   imageHeight: number,
 *   viewportWidth: number,
 *   viewportHeight: number,
 *   faces: Array<{ x: number, y: number, width: number, height: number, score?: number }>,
 * }} params
 */
export function computeFaceCropState({
  imageWidth,
  imageHeight,
  viewportWidth,
  viewportHeight,
  faces = [],
}) {
  const validFaces = (faces || []).filter(
    (f) =>
      f &&
      Number.isFinite(f.x) &&
      Number.isFinite(f.y) &&
      Number.isFinite(f.width) &&
      Number.isFinite(f.height) &&
      f.width > 0 &&
      f.height > 0
  );

  if (validFaces.length === 0) {
    return clampCropOffsets({
      imageWidth,
      imageHeight,
      viewportWidth,
      viewportHeight,
      zoom: 1,
      offsetX: 0,
      offsetY: 0,
    });
  }

  // Union bounding box covering all detected faces
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const face of validFaces) {
    minX = Math.min(minX, face.x);
    minY = Math.min(minY, face.y);
    maxX = Math.max(maxX, face.x + face.width);
    maxY = Math.max(maxY, face.y + face.height);
  }

  minX = clamp(minX, 0, imageWidth);
  minY = clamp(minY, 0, imageHeight);
  maxX = clamp(maxX, minX + 1, imageWidth);
  maxY = clamp(maxY, minY + 1, imageHeight);

  const unionW = maxX - minX;
  const unionH = maxY - minY;

  const baseScale = Math.max(viewportWidth / imageWidth, viewportHeight / imageHeight);

  // Target portrait framing:
  // Single face -> face occupies ~42% of viewport height (room for hair & shoulders)
  // Multiple faces -> union box fits comfortably within ~68% width and ~55% height
  let desiredZoom = 1;
  if (validFaces.length === 1) {
    const faceHeightAtZoom1 = unionH * baseScale;
    const faceWidthAtZoom1 = unionW * baseScale;
    const zoomByHeight = (viewportHeight * 0.42) / Math.max(1, faceHeightAtZoom1);
    const zoomByWidth = (viewportWidth * 0.48) / Math.max(1, faceWidthAtZoom1);
    desiredZoom = Math.min(zoomByHeight, zoomByWidth);
  } else {
    const groupHeightAtZoom1 = unionH * baseScale;
    const groupWidthAtZoom1 = unionW * baseScale;
    const zoomByHeight = (viewportHeight * 0.55) / Math.max(1, groupHeightAtZoom1);
    const zoomByWidth = (viewportWidth * 0.72) / Math.max(1, groupWidthAtZoom1);
    desiredZoom = Math.min(zoomByHeight, zoomByWidth);
  }

  // Keep auto-zoom pleasant and never extreme
  const autoZoom = clamp(desiredZoom, MIN_ZOOM, 2.4);
  const scale = baseScale * autoZoom;

  // Focus point slightly above geometric center of face box (eye line)
  const focusX = minX + unionW / 2;
  const focusY = minY + unionH * 0.45;

  // Place focus point horizontally centered and slightly above vertical center (44%)
  const targetViewX = viewportWidth * 0.5;
  const targetViewY = viewportHeight * 0.44;

  const rawOffsetX = (targetViewX - viewportWidth / 2) - (focusX - imageWidth / 2) * scale;
  const rawOffsetY = (targetViewY - viewportHeight / 2) - (focusY - imageHeight / 2) * scale;

  return clampCropOffsets({
    imageWidth,
    imageHeight,
    viewportWidth,
    viewportHeight,
    zoom: autoZoom,
    offsetX: rawOffsetX,
    offsetY: rawOffsetY,
  });
}
