#!/usr/bin/env node
// Takes the pictures of the promo page from a running Photo Commander server.
//
//   node site/tools/shots.mjs <url> <folder> [--only library,edit-panel] [--png]
//   node site/tools/shots.mjs http://127.0.0.1:4898/ site/img
//
// Writes <name>.webp (2560 px wide), <name>-1280.webp and og.png. Needs Chrome, `cwebp` and
// `magick` (brew install webp imagemagick). Never point it at private photos: the pictures are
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
const LARGE = [1480, 925, 2];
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
  'grid.badges': true,
  'viewer.filmstrip': true,
  'viewer.pinToolbar': true,
  'layout.inspectorWidth': 372,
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
      await sleep(140);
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

  async function click(expression) {
    const at = await rect(expression);
    if (!at) throw new Error(`Element not found: ${expression}`);
    await page.mouse(at.x, at.y, true);
    await sleep(220);
  }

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
    await page.until(`document.querySelector('app-viewer-stage img, app-viewer-stage canvas')`);
    await page.eval('document.activeElement?.blur()');
    await settled();
    await sleep(600);
  }

  async function waitEditorReady() {
    await page.until(`document.querySelector('app-editor-panel')`);
    await sleep(900);
    await settled();
    await page.eval('document.activeElement?.blur()');
    await sleep(250);
  }

  const png = (name) => join(work, `${name}.png`);

  const scenes = {
    /** Hero: 3-pane library with ratings, colour dots, EXIF histogram & Edit CTA. */
    async library() {
      await open(WIDE, { 'layout.inspector': true, 'grid.tileWidth': 224 });
      await unfold('2026', '2025', '2024');
      await select('PHC_1921.jpg');
    },

    /** Live WebGL2 Edit Panel: Light sliders + 3-Way Color Grading wheels + Actions count. */
    async 'edit-panel'() {
      await open(LARGE, {
        'layout.inspector': true,
        'layout.inspectorWidth': 396,
        'grid.tileWidth': 160,
        'viewer.filmstrip': true,
      });
      await select('PHC_1921.jpg');
      await large();
      await page.key('e');
      await waitEditorReady();
      // Open 3-Way Color Grading right below Light so sliders + 3 color wheels shine together
      await click(`document.querySelectorAll('app-editor-panel .group-head')[2]`);
      // Scroll panel slightly so Light + Color Grading wheels are framed cleanly
      await page.eval(`(() => {
        const sc = document.querySelector('app-editor-panel .panel-scroll');
        if (sc) sc.scrollTop = 190;
      })()`);
      await sleep(500);
      await page.eval('document.activeElement?.blur()');
    },

    /** Portrait Studio (Pro mode) + live Split Compare (Original vs Edited) right on the stage. */
    async 'portrait-studio'() {
      await open(LARGE, {
        'layout.inspector': true,
        'layout.inspectorWidth': 396,
        'grid.tileWidth': 160,
        'viewer.filmstrip': true,
      });
      await select('PHC_2041.jpg');
      await large();
      await page.key('e');
      await waitEditorReady();
      // Hide spot-heal circle pins so the Split Compare line on her face is razor-clean
      await page.key('Q', 8);
      await sleep(200);
      // Switch to Portrait sub-tab
      await click(`document.getElementById('pc-ed-subtab-portrait')`);
      await sleep(400);
      // Switch Portrait Studio to Pro mode & select Studio style
      await click(`document.querySelectorAll('app-portrait-panel .mode-tab')[1]`);
      await sleep(250);
      await click(`document.querySelectorAll('app-portrait-panel .style-chip')[1]`);
      await sleep(250);
      // Turn on live Split Compare right on the photo stage!
      await click(`document.querySelectorAll('app-editor-panel .compare-btn')[1]`);
      await sleep(700);
      await page.eval('document.activeElement?.blur()');
      await sleep(250);
    },

    /** Auto-detected FaceMesh Vector Masks + live Mask Overlay (O) on portrait. */
    async 'masks-retouch'() {
      await open(LARGE, {
        'layout.inspector': true,
        'layout.inspectorWidth': 396,
        'grid.tileWidth': 160,
        'viewer.filmstrip': true,
      });
      await select('PHC_2041.jpg');
      await large();
      await page.key('e');
      await waitEditorReady();
      // Hide spot-heal circle pins so the FaceMesh skin mask overlay stands out cleanly
      await page.key('Q', 8);
      await sleep(200);
      // Switch to Masks sub-tab and select "Skin smoothing" (first mask)
      await click(`document.getElementById('pc-ed-subtab-masks')`);
      await sleep(450);
      await click(`document.querySelectorAll('app-mask-panel .mask-select')[0]`);
      await sleep(300);
      // Toggle mask overlay (O) to show FaceMesh vector precision on the stage
      await page.key('o');
      await sleep(600);
      await page.eval('document.activeElement?.blur()');
      await sleep(200);
    },

    /** Light colour scheme with right-click context menu. */
    async light() {
      await open(WIDE, { 'appearance.theme': 'light', 'grid.tileWidth': 280 });
      await unfold('2026', '2025');
      await select('PHC_1994.jpg');
      const at = await rect(`document.querySelector('app-photo-grid img[alt="PHC_1994.jpg"]')`);
      await page.mouse(at.x, at.y, true, 'right');
      await page.until(`document.querySelector('app-context-menu [role="menu"]')`);
      await sleep(250);
    },

    /** Justified rows and nothing else (J + H). */
    async focus() {
      await open(WIDE, { 'grid.justified': true, 'grid.names': false, 'grid.badges': false, 'grid.tileWidth': 380 });
      await page.key('h');
      await sleep(600);
      await settled();
    },

    /** Keyboard shortcuts dialog (?). */
    async shortcuts() {
      await open(WIDE, { 'grid.tileWidth': 224 });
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
      await select('PHC_2041.jpg');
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
      execFileSync('cwebp', ['-quiet', '-q', '84', '-m', '6', '-sharp_yuv', '-resize', width, '0', png(name), '-o', join(folder, out)]);
    if (!only || only.includes(name)) {
      run('2560', `${name}.webp`);
      run('1280', `${name}-1280.webp`);
    }
    if (keep) execFileSync('cp', [png(name), folder]);
    if (name === 'library') {
      execFileSync('magick', [
        png(name),
        '-resize',
        '1200x',
        '-gravity',
        'north',
        '-crop',
        '1200x630+0+0',
        '+repage',
        '-colors',
        '255',
        '-define',
        'png:compression-level=9',
        `PNG8:${join(folder, 'og.png')}`,
      ]);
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
