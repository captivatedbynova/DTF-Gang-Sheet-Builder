// Export full-resolution RGBA PNGs without allocating a full-sheet canvas or Base64 string.
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = (n >>> 1) ^ (0xedb88320 & -(n & 1));
  return n >>> 0;
});
function chunk(type, data) {
  const bytes = new Uint8Array(data.length + 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) bytes[4 + i] = type.charCodeAt(i);
  bytes.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < bytes.length - 4; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 255];
  view.setUint32(bytes.length - 4, (crc ^ 0xffffffff) >>> 0);
  return bytes;
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Safari and other browsers may consume the URL after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// Capture only printable nodes, in their existing layer and drawing order.
// The current editor uses Konva Image nodes and optional Rect guides.
function snapshot(stage, includeGuides) {
  const result = [];
  for (const layer of stage.getLayers()) {
    if (!layer.visible()) continue;
    for (const node of layer.getChildren()) {
      if (!node.visible() || node.hasName('sheet-background') || node.hasName('export-ui') || node.hasName('export-preview')) continue;
      const guide = node.hasName('export-guide');
      if (guide && !includeGuides) continue;
      const kind = node.getClassName();
      if (kind !== 'Image' && !(guide && kind === 'Rect')) continue;
      const image = kind === 'Image' ? node.image() : null;
      if (kind === 'Image' && !image) throw new Error('An artwork image is still loading. Please try again.');
      const box = node.getClientRect({ relativeTo: stage });
      result.push({ kind, image, box, matrix: node.getAbsoluteTransform(stage).getMatrix().slice(),
        width: node.width(), height: node.height(), opacity: node.opacity() * layer.opacity(),
        stroke: node.stroke(), strokeWidth: node.strokeWidth(), dash: node.dash()?.slice() || [] });
    }
  }
  return result;
}

function drawStrip(ctx, nodes, width, top, rows) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, ctx.canvas.height);
  for (const n of nodes) {
    if (n.box.y + n.box.height < top - 2 || n.box.y > top + rows + 2) continue;
    ctx.save();
    const [a,b,c,d,e,f] = n.matrix;
    ctx.setTransform(a,b,c,d,e,f-top);
    ctx.globalAlpha = n.opacity;
    if (n.kind === 'Image') ctx.drawImage(n.image, 0, 0, n.width, n.height);
    else if (n.stroke && n.strokeWidth > 0) {
      ctx.strokeStyle = n.stroke;
      ctx.lineWidth = n.strokeWidth;
      ctx.setLineDash(n.dash);
      ctx.strokeRect(0, 0, n.width, n.height);
    }
    ctx.restore();
  }
}

export async function exportTransparentPng(stage, sheet, options = {}) {
  const { includeGuides = false, includeDpiMetadata = true, onProgress = () => {} } = options;
  const width = sheet.widthPx, height = sheet.heightPx;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width > 0x7fffffff || height > 0x7fffffff) throw new Error('Invalid sheet dimensions.');
  if (typeof CompressionStream !== 'function') throw new Error('Please update your browser or use a current version of Chrome, Edge, Firefox or Safari to export. Your design has not been changed.');
  const nodes = snapshot(stage, includeGuides);
  const canvas = document.createElement('canvas');
  const stripHeight = Math.min(height, 128, Math.max(1, Math.floor(4_000_000 / width)));
  canvas.width = width;
  canvas.height = stripHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Could not allocate export canvas. Try a desktop browser.');
  // A small probe detects browsers that silently refuse oversized canvases.
  ctx.fillStyle = '#ff0000'; ctx.fillRect(width - 1, stripHeight - 1, 1, 1);
  if (ctx.getImageData(width - 1, stripHeight - 1, 1, 1).data[0] !== 255) throw new Error('This device cannot render the sheet width at the selected DPI. Try a desktop browser.');
  const header = new Uint8Array(13);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, width); hv.setUint32(4, height);
  header[8] = 8; header[9] = 6; // 8-bit RGBA, non-interlaced
  const parts = [SIGNATURE, chunk('IHDR', header)];
  if (includeDpiMetadata) {
    const phys = new Uint8Array(9); const pv = new DataView(phys.buffer);
    const ppm = Math.round((Number(sheet.dpi) || 300) / 0.0254);
    pv.setUint32(0, ppm); pv.setUint32(4, ppm); phys[8] = 1;
    parts.push(chunk('pHYs', phys));
  }
  const stream = new CompressionStream('deflate');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const drain = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(chunk('IDAT', value));
    }
  })();
  // Attach a rejection handler immediately; the main try/catch handles it below.
  drain.catch(() => {});
  const stride = width * 4;
  try {
    for (let top = 0; top < height; top += stripHeight) {
      const rows = Math.min(stripHeight, height - top);
      drawStrip(ctx, nodes, width, top, rows);
      const rgba = ctx.getImageData(0, 0, width, rows).data;
      const filtered = new Uint8Array((stride + 1) * rows);
      for (let y = 0; y < rows; y++) {
        const src = y * stride, dst = y * (stride + 1);
        // PNG Sub filter for lossless compression; the first pixel is unchanged.
        filtered[dst] = 1;
        for (let x = 0; x < stride; x++) filtered[dst + 1 + x] = rgba[src + x] - (x >= 4 ? rgba[src + x - 4] : 0);
      }
      await writer.write(filtered);
      onProgress(Math.floor((top + rows) * 100 / height));
      // Yield to UI and input events instead of blocking the page.
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    await writer.close();
    await drain;
    parts.push(chunk('IEND', new Uint8Array(0)));
    return new Blob(parts, { type: 'image/png' });
  } catch (error) {
    await writer.abort(error).catch(() => {});
    await reader.cancel(error).catch(() => {});
    await drain.catch(() => {});
    throw error;
  } finally {
    canvas.width = canvas.height = 1;
  }
}
