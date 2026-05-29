/**
 * Generate Android launcher + splash PNGs from src/assets/ALALA_logo.png.
 * Logos are inset so the full purple outer ring survives Android circular masks.
 */
import { mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import sharp from 'sharp';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const source = join(root, 'src', 'assets', 'ALALA_logo.png');
const resRoot = join(root, 'android', 'app', 'src', 'main', 'res');

/** White splash / icon background (not black). */
const BG = { r: 255, g: 255, b: 255, alpha: 1 };

const launcherSizes = {
  'mipmap-mdpi': 48,
  'mipmap-hdpi': 72,
  'mipmap-xhdpi': 96,
  'mipmap-xxhdpi': 144,
  'mipmap-xxxhdpi': 192,
};

const foregroundSizes = {
  'mipmap-mdpi': 108,
  'mipmap-hdpi': 162,
  'mipmap-xhdpi': 216,
  'mipmap-xxhdpi': 324,
  'mipmap-xxxhdpi': 432,
};

/** Scale factors — smaller = more padding so purple ring is not clipped. */
const LAUNCHER_SCALE = 0.84;
/** Adaptive icon safe zone ~66%; inset further for outer purple ring. */
const FOREGROUND_SCALE = 0.58;
/** Splash animated icon is circular; keep full logo inside the mask. */
const SPLASH_SCALE = 0.56;

/**
 * Flatten near-black outer pixels to transparent, then composite on white.
 * Keeps the purple circle + white inner area; drops black letterboxing.
 */
async function prepareLogo() {
  const { data, info } = await sharp(source).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  const ch = 4;

  for (let p = 0; p < w * h; p++) {
    const i = p * ch;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    if (r < 28 && g < 28 && b < 28) {
      data[i + 3] = 0;
    }
  }

  return sharp(Buffer.from(data), { raw: { width: w, height: h, channels: ch } }).png().toBuffer();
}

async function writeLogoPng(outPath, canvasSize, logoScale, logoBuffer) {
  mkdirSync(dirname(outPath), { recursive: true });
  const inner = Math.max(1, Math.round(canvasSize * logoScale));

  const logo = await sharp(logoBuffer)
    .resize(inner, inner, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();

  await sharp({
    create: {
      width: canvasSize,
      height: canvasSize,
      channels: 4,
      background: BG,
    },
  })
    .composite([{ input: logo, gravity: 'center' }])
    .png()
    .toFile(outPath);
}

const logoBuffer = await prepareLogo();

for (const [folder, size] of Object.entries(launcherSizes)) {
  const dir = join(resRoot, folder);
  await writeLogoPng(join(dir, 'ic_launcher.png'), size, LAUNCHER_SCALE, logoBuffer);
  await writeLogoPng(join(dir, 'ic_launcher_round.png'), size, LAUNCHER_SCALE, logoBuffer);
}

for (const [folder, size] of Object.entries(foregroundSizes)) {
  const dir = join(resRoot, folder);
  await writeLogoPng(join(dir, 'ic_launcher_foreground.png'), size, FOREGROUND_SCALE, logoBuffer);
}

await writeLogoPng(join(resRoot, 'drawable', 'splash_logo.png'), 512, SPLASH_SCALE, logoBuffer);

console.log('Android icons + splash generated from ALALA_logo.png (white bg, padded fit)');
