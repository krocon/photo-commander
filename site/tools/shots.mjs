#!/usr/bin/env node
// Takes the pictures of the promo page from a running Photo Commander server.
//
//   node site/tools/shots.mjs <url> <folder> [--only library,light] [--png]
//   node site/tools/shots.mjs http://127.0.0.1:4898/ site/img
//
// Writes <name>.webp (2560 px wide), <name>-1280.webp and og.png. Needs Chrome, `cwebp` and
// `magick` (brew install webp imagemagick). The photos come from demo-photos.py; how the server
// is started for this is in site/README.md. Never point it at private photos: the pictures are
// published.

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch, sleep } from './chrome.mjs';

const args = process.argv.slice(2);
const keep = args.includes('--png');
const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;
const [url, folder] = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--only');
if (!url || !folder) {
  console.error('usage: node shots.mjs <url> <folder> [--only name,name] [--png]');
  process.exit(2);
}

const WIDE = [1600, 1000, 2];
/** Smaller window, same shape: the photo fills the large view although it has only 2430 px. */
const LARGE = [1440, 900, 2];
const PHONE = [390, 844, 3];

/** Settings of all pictures; the names are the ones of settings-schema.json. */
const BASE = {
  'general.language': 'en',
  'appearance.theme': 'dark',
  'library.recursive': true,
  'library.sort': 'taken',
  'library.sortDesc': true,
  'grid.folders': false,
  'grid.names': true,
  'viewer.filmstrip': true,
  'viewer.pinToolbar': true,
};

const browser = await launch();
const work = await mkdtemp(join(tmpdir(), 'pc-shots-png-'));
let failed = false;
try {
  await mkdir(folder, { recursive: true });
  const page = await browser.page();
  await page.media({ 'prefers-color-scheme': 'dark', 'prefers-reduced-motion': 'reduce' });

  /** Loads the app with these settings and waits for the pictures. */
  async function open(size, settings = {}) {
    await page.size(...size, size === PHONE);
    await page.goto(url);
    const stored = JSON.stringify({ v: 1, settings: { ...BASE, ...settings } });
    await page.eval(`localStorage.clear(); localStorage.setItem('pc.settings', ${JSON.stringify(stored)})`);
    // the app writes its settings when it is left: go by way of a page that is not the app
    await page.goto('about:blank#');
    await page.goto(url);
    await page.until(`document.querySelector('app-photo-grid img')`);
    await settled();
  }

  /** All pictures are there and none came in the last half second. */
  async function settled() {
    let last = '';
    for (let same = 0; same < 5; ) {
      await sleep(120);
      const now = await page.eval(`(() => {
        const all = [...document.images].filter((i) => i.offsetWidth);
        return all.every((i) => i.complete && i.naturalWidth) ? all.map((i) => i.src).join() : 'wait' + Math.random();
      })()`);
      same = now === last ? same + 1 : 0;
      last = now;
    }
  }

  const rect = (expression) =>
    page.eval(`(() => {
      const node = ${expression};
      if (!node) return null;
      const r = node.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);

  /** Selects a photo of the grid by its name; one that is not there: the first photo stays. */
  async function select(name) {
    const at = await rect(`document.querySelector('app-photo-grid img[alt="${name}"]')`);
    if (!at) console.warn(`  ${name} is not in the window, the first photo stays selected`);
    else await page.mouse(at.x, at.y, true);
    await settled();
  }

  /** Opens folders of the tree by their names, from the top down. */
  async function unfold(...names) {
    for (const name of names) {
      const at = await rect(
        `document.querySelector('[role="treeitem"][aria-expanded="false"]:has(.name[title="${name}"]) .arrow')`,
      );
      if (at) await page.mouse(at.x, at.y, true);
      await sleep(250);
    }
    await page.mouse(5, 995);
  }

  async function show(name) {
    const at = await rect(`document.querySelector('[role="treeitem"] .name[title="${name}"]')`);
    if (at) await page.mouse(at.x, at.y, true);
    await sleep(300);
    await settled();
  }

  async function large() {
    await page.key('Enter');
    await page.until(`document.querySelector('app-viewer-stage img')`);
    // as after a click: without the ring that shows the keyboard where it is
    await page.eval('document.activeElement.blur()');
    await settled();
    await sleep(500);
  }

  const png = (name) => join(work, `${name}.png`);

  const scenes = {
    async library() {
      await open(WIDE, { 'layout.inspector': true, 'grid.tileWidth': 220 });
      await unfold('2026', '2025', '2024');
      await select('PHC_1310.jpg');
    },
    async 'large-view'() {
      await open(LARGE, { 'layout.inspector': true, 'grid.tileWidth': 160 });
      await select('PHC_1221.jpg');
      await large();
    },
    async light() {
      await open(WIDE, { 'appearance.theme': 'light', 'grid.tileWidth': 300 });
      await unfold('2025');
      await show('2025');
      await select('PHC_1622.jpg');
      const at = await rect(`document.querySelector('app-photo-grid img[alt="PHC_1622.jpg"]')`);
      await page.mouse(at.x, at.y, true, 'right');
      await page.until(`document.querySelector('app-context-menu [role="menu"]')`);
      await sleep(200);
    },
    /** Justified rows and nothing else. */
    async focus() {
      await open(WIDE, { 'grid.justified': true, 'grid.names': false, 'grid.badges': false, 'grid.tileWidth': 400 });
      await page.key('h');
      await sleep(600);
      await settled();
    },
    async shortcuts() {
      await open(WIDE, { 'grid.tileWidth': 220 });
      await page.key('?', 8);
      await page.until(`document.querySelector('dialog[open], [role="dialog"]')`);
      await sleep(300);
    },
    /** Three phones side by side on the background of the page. */
    async phone() {
      const settings = { 'grid.tileWidth': 160, 'viewer.filmstrip': true };
      await page.touch(true);
      await open(PHONE, settings);
      await page.shot(png('phone-1'));
      await select('PHC_1383.jpg');
      await large();
      await page.shot(png('phone-2'));
      await open(PHONE, settings);
      await page.key('b');
      await sleep(400);
      await unfold('2026', '2025');
      await page.shot(png('phone-3'));
      await page.touch(false);
      const images = await Promise.all(
        [1, 2, 3].map(async (n) => (await readFile(png(`phone-${n}`))).toString('base64')),
      );
      const html = join(work, 'phone.html');
      await writeFile(
        html,
        `<!doctype html><style>
          body { display: flex; justify-content: center; align-items: center; gap: 72px; height: 1000px; margin: 0;
                 background: radial-gradient(120% 90% at 50% 0%, #26282e, #121316 60%); }
          img { width: 390px; border: 10px solid #050506; border-radius: 46px; outline: 1px solid #ffffff2e;
                box-shadow: 0 40px 70px #000a; }
        </style>${images.map((data) => `<img src="data:image/png;base64,${data}">`).join('')}`,
      );
      await page.size(...WIDE);
      await page.goto(`file://${html}`);
      await sleep(300);
    },
  };

  for (const [name, scene] of Object.entries(scenes)) {
    if (only && !only.includes(name) && !(name === 'library' && only.includes('og'))) continue;
    console.log(name);
    await scene();
    await page.shot(png(name));
    const run = (width, out) =>
      execFileSync('cwebp', ['-quiet', '-q', '82', '-m', '6', '-sharp_yuv', '-resize', width, '0', png(name), '-o', join(folder, out)]);
    if (!only || only.includes(name)) {
      run('2560', `${name}.webp`);
      run('1280', `${name}-1280.webp`);
    }
    if (keep) execFileSync('cp', [png(name), folder]);
    if (name === 'library') {
      // the picture for links in chats and social networks
      execFileSync('magick', [png(name), '-resize', '1200x', '-gravity', 'north', '-crop', '1200x630+0+0', '+repage', '-colors', '255', '-define', 'png:compression-level=9', `PNG8:${join(folder, 'og.png')}`]);
    }
  }
  if (page.problems.length) console.warn('The app reported:', [...new Set(page.problems)]);
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await browser.close();
  await rm(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
