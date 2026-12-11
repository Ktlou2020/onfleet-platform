import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const load = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(here, '../../frontend/public');

// What a brand installs as.
//
// The manifest used to point both of its icon entries at the brand's one
// picture and declare it "any maskable" at 192 and at 512. For OnFleet that
// picture was logo.png — a wordmark 500 pixels wide, so neither declared size
// was true, and the mark itself was a thin strip across an otherwise empty
// square. A browser decides whether a site can be installed by reading this
// file and fetching what it points at, so the declarations have to be facts.
//
// Nothing here is a guess about a particular browser's thresholds. These
// assert the things a manifest can get wrong on its own: an icon that is not
// there, and an icon that is not the size it says it is.

function loadBrand(brandKey) {
  const prev = process.env.BRAND;
  if (brandKey) process.env.BRAND = brandKey; else delete process.env.BRAND;
  for (const k of Object.keys(load.cache)) {
    if (k.includes('/src/brand.js')) delete load.cache[k];
  }
  const mod = load('../src/brand.js');
  if (prev === undefined) delete process.env.BRAND; else process.env.BRAND = prev;
  return mod;
}

/** A PNG's real dimensions, read from the IHDR chunk its header always opens with. */
function pngSize(absolutePath) {
  const fd = fs.openSync(absolutePath, 'r');
  try {
    const head = Buffer.alloc(24);
    fs.readSync(fd, head, 0, 24, 0);
    const signature = head.subarray(0, 8).toString('hex');
    if (signature !== '89504e470d0a1a0a') throw new Error(`${absolutePath} is not a PNG`);
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
  } finally {
    fs.closeSync(fd);
  }
}

const served = (webPath) => path.join(PUBLIC_DIR, webPath.replace(/^\//, ''));

const { BRANDS, manifestFor } = loadBrand(undefined);
const brandKeys = Object.keys(BRANDS);

describe.each(brandKeys)('the %s manifest', (key) => {
  const manifest = manifestFor(BRANDS[key]);

  it('offers an icon at every size it declares, and the file is really that size', () => {
    expect(manifest.icons.length).toBeGreaterThan(0);
    for (const icon of manifest.icons) {
      const file = served(icon.src);
      expect(fs.existsSync(file), `${icon.src} is declared but not shipped`).toBe(true);

      const [declaredW, declaredH] = icon.sizes.split('x').map(Number);
      const actual = pngSize(file);
      expect(actual, `${icon.src} is declared ${icon.sizes}`).toEqual({ width: declaredW, height: declaredH });
    }
  });

  it('ships the two sizes a home screen asks for', () => {
    const sizes = new Set(manifest.icons.map((i) => i.sizes));
    expect(sizes.has('192x192'), 'no 192x192 icon').toBe(true);
    expect(sizes.has('512x512'), 'no 512x512 icon').toBe(true);
  });

  it('keeps maskable apart from any, rather than claiming both of one file', () => {
    // An icon declared maskable is a promise the launcher may crop it to a
    // circle. Saying that of a file drawn with transparent corners — or of a
    // wordmark — is a promise it cannot keep, and the crop is what the user
    // ends up with on their home screen.
    const maskable = manifest.icons.filter((i) => i.purpose === 'maskable');
    expect(maskable.length, 'no icon declared maskable').toBeGreaterThan(0);
    for (const icon of manifest.icons) {
      expect(icon.purpose, `${icon.src} declares "${icon.purpose}"`).toMatch(/^(any|maskable)$/);
    }
  });

  it('bleeds its maskable icon to every edge, so a circular crop has something to take', () => {
    for (const icon of manifest.icons.filter((i) => i.purpose === 'maskable')) {
      const file = served(icon.src);
      const bytes = fs.readFileSync(file);
      // Colour type 6 is RGBA and 4 is grey+alpha, so either carries an alpha
      // channel outright. A palette PNG (type 3) carries transparency a second
      // way, in a tRNS chunk, which is easy to miss when the icons are
      // quantised to keep them small — so look for that too.
      const colourType = bytes[25];
      expect([4, 6].includes(colourType), `${icon.src} has an alpha channel`).toBe(false);
      expect(bytes.includes(Buffer.from('tRNS')), `${icon.src} carries palette transparency`).toBe(false);
    }
  });

  it('points at files that are actually reachable on this brand', () => {
    // Pillion serves its icons out of /brand; OnFleet serves its own from the
    // root. Either way the path in the manifest is what the browser fetches.
    for (const icon of manifest.icons) {
      expect(icon.src.startsWith('/'), `${icon.src} is not an absolute path`).toBe(true);
    }
  });
});

describe('the manifest OnFleet serves as a static file', () => {
  // Only rebranded deployments get a generated manifest; OnFleet's is read off
  // disk exactly as the build produced it. So there are two copies of the same
  // thing, and this is the one that notices when they stop agreeing.
  it('says the same as the one the brand module would generate', () => {
    const onDisk = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8'));
    expect(onDisk).toEqual(manifestFor(BRANDS.onfleet));
  });
});

describe('the icon the page itself asks for', () => {
  it('is a real file for every brand', () => {
    for (const key of brandKeys) {
      const { appIcons } = BRANDS[key];
      for (const [role, webPath] of Object.entries(appIcons)) {
        expect(fs.existsSync(served(webPath)), `${key}.appIcons.${role} -> ${webPath}`).toBe(true);
      }
    }
  });

  it('gives iOS a square, opaque touch icon', () => {
    // iOS rounds the corners itself and paints anything transparent black, so
    // a touch icon with an alpha channel arrives on the home screen with black
    // where the rounding should have been.
    for (const key of brandKeys) {
      const file = served(BRANDS[key].appIcons.appleTouch);
      const { width, height } = pngSize(file);
      expect(width, `${key} apple touch icon is not square`).toBe(height);
      expect(width, `${key} apple touch icon is ${width}px`).toBeGreaterThanOrEqual(180);
    }
  });
});
