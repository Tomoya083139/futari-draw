import type { ShiritoriEntry, SplitOrientation } from '../types/game';
import { evaluateShiritoriChain } from './japanese';

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Stitch two half-canvas data URLs into a seamless 600x600 square image */
export async function stitchHalfImages(
  firstHalfUrl: string,
  secondHalfUrl: string,
  orientation: SplitOrientation
): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = 600;
  canvas.height = 600;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, 600, 600);

  const [img1, img2] = await Promise.all([
    firstHalfUrl ? loadImage(firstHalfUrl).catch(() => null) : Promise.resolve(null),
    secondHalfUrl ? loadImage(secondHalfUrl).catch(() => null) : Promise.resolve(null),
  ]);

  if (orientation === 'vertical') {
    if (img1) ctx.drawImage(img1, 0, 0, 300, 600);
    if (img2) ctx.drawImage(img2, 300, 0, 300, 600);
  } else {
    if (img1) ctx.drawImage(img1, 0, 0, 600, 300);
    if (img2) ctx.drawImage(img2, 0, 300, 600, 300);
  }

  return canvas.toDataURL('image/png');
}

/** Create a framed shareable PNG card for Half-and-Half or Guess artwork */
export async function createArtworkCardPng(options: {
  imageDataUrl: string;
  title: string;
  subtitle: string;
  badge: string;
  accentColor?: string;
}): Promise<string> {
  const width = 720;
  const height = 880;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;

  const accent = options.accentColor ?? '#FF708D';

  // Warm paper background
  ctx.fillStyle = '#FFFBF2';
  ctx.fillRect(0, 0, width, height);

  // Sketchbook card frame
  drawRoundedRect(ctx, 20, 20, width - 40, height - 40, 28);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.lineWidth = 4.5;
  ctx.strokeStyle = '#3E322C';
  ctx.stroke();

  // Top badge
  drawRoundedRect(ctx, 56, 46, 200, 42, 21);
  ctx.fillStyle = accent;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#3E322C';
  ctx.stroke();

  ctx.fillStyle = '#FFFFFF';
  ctx.font = '700 22px "Yomogi", "Zen Maru Gothic", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(options.badge, 56 + 100, 67);

  // Brand watermark
  ctx.fillStyle = '#786960';
  ctx.font = '700 20px "Yomogi", "Zen Maru Gothic", sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText('ふたりおえかき', width - 56, 67);

  // Main title
  ctx.fillStyle = '#3E322C';
  ctx.font = '700 36px "Yomogi", "Zen Maru Gothic", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(options.title, width / 2, 132, width - 110);

  // Artwork canvas box
  const artX = 60;
  const artY = 172;
  const artSize = 600;

  drawRoundedRect(ctx, artX + 7, artY + 7, artSize, artSize, 22);
  ctx.fillStyle = '#3E322C';
  ctx.fill();

  drawRoundedRect(ctx, artX, artY, artSize, artSize, 22);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();

  ctx.save();
  drawRoundedRect(ctx, artX, artY, artSize, artSize, 22);
  ctx.clip();
  try {
    const img = await loadImage(options.imageDataUrl);
    ctx.drawImage(img, artX, artY, artSize, artSize);
  } catch {
    // leave white if empty
  }
  ctx.restore();

  drawRoundedRect(ctx, artX, artY, artSize, artSize, 22);
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#3E322C';
  ctx.stroke();

  // Footer credits
  ctx.fillStyle = '#5A4A42';
  ctx.font = '700 23px "Yomogi", "Zen Maru Gothic", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(options.subtitle, width / 2, 818, width - 110);

  return canvas.toDataURL('image/png');
}

/** Create a comic-strip result PNG for Picture Shiritori */
export async function createShiritoriResultPng(
  entries: ShiritoriEntry[],
  hostName: string,
  guestName: string
): Promise<string> {
  const { checks, streak } = evaluateShiritoriChain(entries.map((e) => e.word));
  const cols = 2;
  const rows = Math.ceil(entries.length / cols);
  const cellW = 310;
  const cellH = 370;
  const padX = 40;
  const headerH = 152;
  const footerH = 68;
  const width = padX * 2 + cols * cellW + 24;
  const height = headerH + rows * cellH + footerH;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#FFFBF2';
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = '#3E322C';
  ctx.font = '700 36px "Yomogi", "Zen Maru Gothic", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('絵しりとり こたえあわせ', width / 2, 54);

  drawRoundedRect(ctx, width / 2 - 130, 78, 260, 46, 23);
  ctx.fillStyle = '#FFE066';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#3E322C';
  ctx.stroke();

  ctx.fillStyle = '#3E322C';
  ctx.font = '700 24px "Yomogi", "Zen Maru Gothic", sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillText(`${streak} つづいた！`, width / 2, 101);

  const imgs = await Promise.all(
    entries.map((e) => loadImage(e.imageDataUrl).catch(() => null))
  );

  entries.forEach((entry, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x = padX + col * (cellW + 24);
    const y = headerH + row * cellH;
    const check = checks[idx];

    drawRoundedRect(ctx, x + 5, y + 5, cellW, cellH - 22, 18);
    ctx.fillStyle = '#3E322C';
    ctx.fill();

    drawRoundedRect(ctx, x, y, cellW, cellH - 22, 18);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = '#3E322C';
    ctx.stroke();

    ctx.fillStyle = '#68A8FF';
    drawRoundedRect(ctx, x + 12, y + 12, 68, 28, 14);
    ctx.fill();
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '700 16px "Zen Maru Gothic", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(`#${idx + 1}`, x + 46, y + 26);

    ctx.fillStyle = '#786960';
    ctx.font = '700 16px "Yomogi", "Zen Maru Gothic", sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(entry.drawerName, x + cellW - 14, y + 26, 180);

    const imgSize = 232;
    const imgX = x + (cellW - imgSize) / 2;
    const imgY = y + 48;
    const img = imgs[idx];
    if (img) {
      ctx.save();
      drawRoundedRect(ctx, imgX, imgY, imgSize, imgSize, 12);
      ctx.clip();
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(imgX, imgY, imgSize, imgSize);
      ctx.drawImage(img, imgX, imgY, imgSize, imgSize);
      ctx.restore();
    }
    drawRoundedRect(ctx, imgX, imgY, imgSize, imgSize, 12);
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#ECE2D0';
    ctx.stroke();

    const statusIcon = idx === 0 ? '🎯' : check?.connected ? '⭕' : '❌';
    ctx.fillStyle = idx === 0 || check?.connected ? '#3E322C' : '#D63A5C';
    ctx.font = '700 24px "Yomogi", "Zen Maru Gothic", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(`${statusIcon} ${entry.word || '？'}`, x + cellW / 2, y + 314, cellW - 24);
  });

  ctx.fillStyle = '#786960';
  ctx.font = '700 20px "Yomogi", "Zen Maru Gothic", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(`${hostName} & ${guestName} ｜ ふたりおえかき`, width / 2, height - 32);

  return canvas.toDataURL('image/png');
}

/** Save or natively share PNG on mobile & desktop browsers */
export async function savePngImage(dataUrl: string, filename: string): Promise<'shared' | 'downloaded'> {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  const file = new File([blob], filename, { type: 'image/png' });

  // Prefer native Web Share API on iOS / Android so users can tap "画像を保存" directly into Photos
  const isTouchMobile =
    typeof navigator !== 'undefined' &&
    /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);

  if (
    isTouchMobile &&
    typeof navigator.canShare === 'function' &&
    navigator.canShare({ files: [file] })
  ) {
    try {
      await navigator.share({
        files: [file],
        title: 'ふたりおえかき',
      });
      return 'shared';
    } catch (err) {
      // If user cancelled share sheet, fall through only on non-AbortError
      if ((err as DOMException)?.name === 'AbortError') {
        return 'shared';
      }
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return 'downloaded';
}
