import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampCropOffsets,
  computeSourceCropRect,
  computeFaceCropState,
  validateImageFile,
  MIN_ZOOM,
  MAX_ZOOM,
} from '../static/crop-math.js';

test('validateImageFile accepts JPG, PNG and WebP within size limit', () => {
  assert.equal(validateImageFile({ name: 'foto.jpg', type: 'image/jpeg', size: 1024 }).valid, true);
  assert.equal(validateImageFile({ name: 'foto.png', type: 'image/png', size: 2048 }).valid, true);
  assert.equal(validateImageFile({ name: 'foto.webp', type: 'image/webp', size: 4096 }).valid, true);
  // Empty MIME type falls back to valid extension
  assert.equal(validateImageFile({ name: 'foto.JPG', type: '', size: 512 }).valid, true);
});

test('validateImageFile rejects SVG and unsupported formats or oversized files', () => {
  const svgByMime = validateImageFile({ name: 'icon.svg', type: 'image/svg+xml', size: 500 });
  assert.equal(svgByMime.valid, false);
  assert.match(svgByMime.reason, /SVG/i);

  const svgByExt = validateImageFile({ name: 'vector.SVG', type: '', size: 500 });
  assert.equal(svgByExt.valid, false);

  const gif = validateImageFile({ name: 'anim.gif', type: 'image/gif', size: 500 });
  assert.equal(gif.valid, false);

  const tooBig = validateImageFile({ name: 'big.jpg', type: 'image/jpeg', size: 20 * 1024 * 1024 }, 10 * 1024 * 1024);
  assert.equal(tooBig.valid, false);
  assert.match(tooBig.reason, /10 MB/);

  const empty = validateImageFile({ name: 'empty.png', type: 'image/png', size: 0 });
  assert.equal(empty.valid, false);
});

test('clampCropOffsets enforces cover scale with zero empty borders on landscape image', () => {
  // 2000x1000 image in a 700x600 viewport -> cover baseScale = 600/1000 = 0.6
  // rendered at 1x = 1200x600 -> maxOffsetX = (1200-700)/2 = 250, maxOffsetY = 0
  const res = clampCropOffsets({
    imageWidth: 2000,
    imageHeight: 1000,
    viewportWidth: 700,
    viewportHeight: 600,
    zoom: 1,
    offsetX: 9999,
    offsetY: -9999,
  });

  assert.equal(res.baseScale, 0.6);
  assert.equal(res.renderedWidth, 1200);
  assert.equal(res.renderedHeight, 600);
  assert.equal(res.maxOffsetX, 250);
  assert.equal(res.maxOffsetY, 0);
  assert.equal(res.offsetX, 250);
  assert.equal(res.offsetY, 0);
});

test('clampCropOffsets expands pan range correctly when zoomed (1x-3x) and clamps out-of-range zoom', () => {
  const zoomed = clampCropOffsets({
    imageWidth: 1000,
    imageHeight: 1000,
    viewportWidth: 700,
    viewportHeight: 600,
    zoom: 2,
    offsetX: -5000,
    offsetY: 5000,
  });

  // baseScale = 700/1000 = 0.7 -> at 2x, rendered = 1400x1400
  // maxOffsetX = (1400 - 700)/2 = 350, maxOffsetY = (1400 - 600)/2 = 400
  assert.ok(Math.abs(zoomed.renderedWidth - 1400) < 1e-6);
  assert.ok(Math.abs(zoomed.renderedHeight - 1400) < 1e-6);
  assert.ok(Math.abs(zoomed.offsetX - (-350)) < 1e-6);
  assert.ok(Math.abs(zoomed.offsetY - 400) < 1e-6);

  const clampedLow = clampCropOffsets({
    imageWidth: 1000,
    imageHeight: 1000,
    viewportWidth: 700,
    viewportHeight: 600,
    zoom: 0.2,
  });
  assert.equal(clampedLow.zoom, MIN_ZOOM);

  const clampedHigh = clampCropOffsets({
    imageWidth: 1000,
    imageHeight: 1000,
    viewportWidth: 700,
    viewportHeight: 600,
    zoom: 10,
  });
  assert.equal(clampedHigh.zoom, MAX_ZOOM);
});

test('computeSourceCropRect always stays within natural image bounds', () => {
  const rect = computeSourceCropRect({
    imageWidth: 1400,
    imageHeight: 1800,
    viewportWidth: 700,
    viewportHeight: 600,
    zoom: 1.5,
    offsetX: 9999,
    offsetY: -9999,
  });

  assert.ok(rect.sx >= 0);
  assert.ok(rect.sy >= 0);
  assert.ok(rect.sx + rect.sw <= 1400 + 1e-6);
  assert.ok(rect.sy + rect.sh <= 1800 + 1e-6);
  // Output aspect ratio preserved (7:6)
  assert.ok(Math.abs(rect.sw / rect.sh - 700 / 600) < 1e-6);
});

test('computeFaceCropState centers and zooms on a detected face without empty borders', () => {
  // Face located in top-left quadrant of a 2000x1500 image
  const state = computeFaceCropState({
    imageWidth: 2000,
    imageHeight: 1500,
    viewportWidth: 700,
    viewportHeight: 600,
    faces: [{ x: 250, y: 180, width: 220, height: 260, score: 0.96 }],
  });

  assert.ok(state.zoom >= 1 && state.zoom <= 2.4);
  // Shifting image right/down (positive offsets) brings top-left face into center
  assert.ok(state.offsetX > 0);
  assert.ok(state.offsetY > 0);
  assert.ok(Math.abs(state.offsetX) <= state.maxOffsetX + 1e-6);
  assert.ok(Math.abs(state.offsetY) <= state.maxOffsetY + 1e-6);
});

test('computeFaceCropState handles no faces gracefully with centered 1x cover crop', () => {
  const state = computeFaceCropState({
    imageWidth: 1600,
    imageHeight: 1200,
    viewportWidth: 700,
    viewportHeight: 600,
    faces: [],
  });

  assert.equal(state.zoom, 1);
  assert.equal(state.offsetX, 0);
  assert.equal(state.offsetY, 0);
});
