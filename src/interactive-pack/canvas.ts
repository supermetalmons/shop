import type { PackVisual } from './player.ts';

function layer(canvas: HTMLCanvasElement | null, image: HTMLImageElement | undefined) {
  const context = canvas?.getContext('2d');
  if (!context || !canvas || !image || image.naturalWidth <= 0 || image.naturalHeight <= 0) return;
  const { clientWidth, clientHeight } = canvas;
  if (!clientWidth || !clientHeight) return;

  const ratio = window.devicePixelRatio;
  const dpr = Math.min(Number.isFinite(ratio) && ratio > 0 ? ratio : 1, 1080 / Math.max(clientWidth, clientHeight));
  const width = Math.max(1, Math.round(clientWidth * dpr));
  const height = Math.max(1, Math.round(clientHeight * dpr));
  const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight);
  const drawWidth = image.naturalWidth * scale;
  const drawHeight = image.naturalHeight * scale;
  const downscaling = drawWidth < image.naturalWidth || drawHeight < image.naturalHeight;

  return () => {
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    context.clearRect(0, 0, width, height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = downscaling ? 'high' : 'medium';
    context.drawImage(image, (width - drawWidth) / 2, (height - drawHeight) / 2, drawWidth, drawHeight);
  };
}

export function clearLayer(canvas: HTMLCanvasElement | null) {
  if (canvas) canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
}

export function drawPackFrame(box: HTMLCanvasElement | null, front: HTMLCanvasElement | null, frame: PackVisual) {
  const drawBox = layer(box, frame.boxImage);
  const drawFront = frame.stageVisible ? layer(front, frame.foregroundImage) : () => clearLayer(front);
  if (!drawBox || !drawFront) return false;
  drawBox();
  drawFront();
  return true;
}
