// Behaviour of the promo page. Everything here is an extra: without it the page is complete,
// with plain links. No library, no request to any server.

const root = document.documentElement;
const $ = (selector, from = document) => from.querySelector(selector);
const $$ = (selector, from = document) => [...from.querySelectorAll(selector)];
const calm = matchMedia('(prefers-reduced-motion: reduce)');

/* ------------------------------------------------------------ release: version, files, system */

const release = JSON.parse($('#release').textContent);
const withVersion = (text) => text.replaceAll('{version}', release.version);

for (const node of $$('[data-version]')) node.textContent = release.version;
for (const link of $$('[data-file]')) {
  const file = release.files[link.dataset.file];
  if (!file) continue;
  link.href = withVersion(release.base) + withVersion(file);
  const name = $('[data-name]', link);
  if (name) name.textContent = withVersion(file);
}

const SYSTEMS = {
  mac: { name: 'macOS', file: 'mac-dmg', kind: 'Disk image (universal)' },
  windows: { name: 'Windows', file: 'win-exe', kind: 'Installer (64 bit)' },
  linux: { name: 'Linux', file: 'linux-appimage', kind: 'AppImage (64 bit)' },
};

function detect() {
  const agent = navigator.userAgent;
  // phones, tablets and Chromebooks get the server; an iPad calls itself a Mac with a touch screen
  if (/Android|iPhone|iPad|iPod|CrOS/.test(agent)) return null;
  if (/Mac/.test(agent)) return navigator.maxTouchPoints > 1 ? null : 'mac';
  if (/Windows/.test(agent)) return 'windows';
  return /Linux|X11/.test(agent) ? 'linux' : null;
}

const system = detect();
if (system) {
  const { name, file, kind } = SYSTEMS[system];
  for (const button of $$('[data-download]')) {
    button.href = withVersion(release.base) + withVersion(release.files[file]);
    $('span', button).textContent = `Download for ${name}`;
  }
  for (const line of $$('[data-detected]')) line.textContent = `For ${name} · ${kind}`;
  const column = $(`[data-system="${system}"]`);
  column.classList.add('yours');
  $('[data-yours]', column).textContent = 'Your system';
}

/* ------------------------------------------------------------ theme */

const themeButton = $('#theme');
function showTheme() {
  const light = root.dataset.theme === 'light';
  themeButton.setAttribute('aria-label', `Switch to the ${light ? 'dark' : 'light'} theme`);
  $('meta[name="theme-color"]').content = light ? '#f2f1ee' : '#121316';
}
themeButton.hidden = false;
themeButton.addEventListener('click', () => {
  root.dataset.theme = root.dataset.theme === 'light' ? 'dark' : 'light';
  try {
    localStorage.setItem('photo-commander-site.theme', root.dataset.theme);
  } catch {
    // site data is blocked: the choice lives until the page is closed
  }
  showTheme();
});
showTheme();

/* ------------------------------------------------------------ copy, menu */

const said = document.createElement('p');
said.className = 'skip-title';
said.setAttribute('role', 'status');
document.body.append(said);

async function copy(button, text) {
  const label = $('span', button);
  const before = (button.dataset.label ??= label.textContent);
  try {
    await navigator.clipboard.writeText(text);
    label.textContent = 'Copied';
  } catch {
    label.textContent = 'Not possible';
  }
  said.textContent = label.textContent;
  clearTimeout(button.timer);
  button.timer = setTimeout(() => {
    label.textContent = before;
    said.textContent = '';
  }, 1600);
}

if (navigator.clipboard) {
  for (const button of $$('[data-copy]')) {
    button.hidden = false;
    button.addEventListener('click', () =>
      copy(button, document.getElementById(button.dataset.copy).textContent),
    );
  }
  for (const button of $$('[data-copy-link]')) {
    button.hidden = false;
    button.addEventListener('click', () => copy(button, $('link[rel="canonical"]').href));
  }
}

const menu = $('.menu');
menu.addEventListener('click', (event) => {
  if (event.target.closest('a')) menu.open = false;
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !menu.open) return;
  menu.open = false;
  $('summary', menu).focus();
});
document.addEventListener('pointerdown', (event) => {
  if (menu.open && !menu.contains(event.target)) menu.open = false;
});

/* ------------------------------------------------------------ portrait studio before / after lab */

const scenesNode = $('#portrait-scenes');
const stage = $('#compare-stage');
if (scenesNode && stage) {
  const scenes = JSON.parse(scenesNode.textContent);
  const tabs = $$('.studio-tab');
  const panel = $('#pt-panel');
  const rangeInput = $('#portrait-split');
  const imgBefore = $('#cmp-before');
  const imgAfter = $('#cmp-after');
  const titleEl = $('#cmp-title');
  const detailEl = $('#cmp-detail');
  const opsEl = $('#cmp-ops');
  const peekBtn = $('#cmp-peek');
  const badgeBefore = $('#cmp-badge-before');
  const badgeAfter = $('#cmp-badge-after');
  const presetBtns = $$('[data-split-set]');

  const setSplit = (value) => {
    const pct = Math.min(100, Math.max(0, Math.round(Number(value))));
    stage.style.setProperty('--split', `${pct}%`);
    rangeInput.value = String(pct);
    rangeInput.setAttribute('aria-valuetext', `${pct}% original, ${100 - pct}% retouched`);
    badgeBefore?.classList.toggle('dim', pct < 14);
    badgeAfter?.classList.toggle('dim', pct > 86);
    for (const btn of presetBtns) {
      btn.classList.toggle('active', Number(btn.dataset.splitSet) === pct);
    }
  };

  rangeInput.addEventListener('input', () => setSplit(rangeInput.value));
  rangeInput.addEventListener('pointerdown', () => stage.classList.add('dragging'));
  const stopDrag = () => stage.classList.remove('dragging');
  rangeInput.addEventListener('pointerup', stopDrag);
  rangeInput.addEventListener('pointercancel', stopDrag);
  rangeInput.addEventListener('dblclick', () => setSplit(50));

  for (const btn of presetBtns) {
    btn.addEventListener('click', () => setSplit(btn.dataset.splitSet));
  }

  // Hold to peek original — mirrors Photo Commander's `\` / Original hold workflow
  const setPeek = (on) => {
    stage.classList.toggle('peeking', on);
    peekBtn.classList.toggle('active', on);
    badgeAfter?.classList.toggle('dim', on || Number(rangeInput.value) > 86);
    if (on) badgeBefore?.classList.remove('dim');
    else badgeBefore?.classList.toggle('dim', Number(rangeInput.value) < 14);
  };
  peekBtn.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    peekBtn.setPointerCapture?.(e.pointerId);
    setPeek(true);
  });
  peekBtn.addEventListener('pointerup', () => setPeek(false));
  peekBtn.addEventListener('pointercancel', () => setPeek(false));
  peekBtn.addEventListener('lostpointercapture', () => setPeek(false));
  peekBtn.addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      setPeek(true);
    }
  });
  peekBtn.addEventListener('keyup', (e) => {
    if (e.key === ' ' || e.key === 'Enter') setPeek(false);
  });
  peekBtn.addEventListener('blur', () => setPeek(false));

  const selectScene = (key, focusTab = false) => {
    const data = scenes[key];
    if (!data) return;
    for (const tab of tabs) {
      const on = tab.dataset.scene === key;
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      if (on) {
        panel.setAttribute('aria-labelledby', tab.id);
        if (focusTab) tab.focus();
        tab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      }
    }
    imgBefore.src = data.before;
    imgBefore.alt = data.altBefore;
    imgAfter.src = data.after;
    imgAfter.alt = data.altAfter;
    titleEl.textContent = data.title;
    detailEl.textContent = data.detail;
    opsEl.replaceChildren(
      ...data.ops.map((op) => {
        const li = document.createElement('li');
        li.textContent = op;
        return li;
      }),
    );
    setSplit(50);
  };

  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => selectScene(tab.dataset.scene));
    tab.addEventListener('keydown', (e) => {
      const last = tabs.length - 1;
      const next = {
        ArrowLeft: index === 0 ? last : index - 1,
        ArrowRight: index === last ? 0 : index + 1,
        Home: 0,
        End: last,
      }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      selectScene(tabs[next].dataset.scene, true);
    });
  });

  // Gently warm the other scene images once the page is idle so tab switching is instant
  const warm = () => {
    for (const [key, data] of Object.entries(scenes)) {
      if (key === 'cafe') continue;
      for (const src of [data.before, data.after]) {
        const preload = new Image();
        preload.decoding = 'async';
        preload.src = src;
      }
    }
  };
  if ('requestIdleCallback' in window) requestIdleCallback(warm, { timeout: 2500 });
  else setTimeout(warm, 1200);
}

/* ------------------------------------------------------------ native screenshot lightbox */

const lightbox = $('#lightbox');
if (lightbox && typeof lightbox.showModal === 'function') {
  const lbImg = $('#lb-img');
  const lbCaption = $('#lb-caption');
  const lbRaw = $('#lb-raw');
  const lbClose = $('#lb-close');

  for (const link of $$('.shot-link')) {
    link.addEventListener('click', (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
        return;
      }
      event.preventDefault();
      const preview = $('img', link);
      lbImg.src = link.getAttribute('href');
      lbImg.alt = preview?.alt ?? '';
      lbCaption.textContent = link.dataset.caption || preview?.alt || '';
      lbRaw.href = link.getAttribute('href');
      lightbox.showModal();
    });
  }

  lbClose.addEventListener('click', () => lightbox.close());
  lightbox.addEventListener('close', () => lbImg.removeAttribute('src'));
  lightbox.addEventListener('click', (event) => {
    if (event.target === lightbox) lightbox.close();
  });
}

/* ------------------------------------------------------------ blocks appear when they are reached */

if ('IntersectionObserver' in window && !calm.matches) {
  const seen = new IntersectionObserver(
    (entries) => {
      for (const { isIntersecting, target } of entries) {
        if (!isIntersecting) continue;
        target.classList.add('in');
        seen.unobserve(target);
      }
    },
    { rootMargin: '0px 0px -6% 0px' },
  );
  for (const node of $$('.reveal')) seen.observe(node);
} else {
  for (const node of $$('.reveal')) node.classList.add('in');
}

/* ------------------------------------------------------------ ruler

   The scale belongs to the document, the marker to the window. A value v (0…1) stands at
   `TOP + v · (height − TOP − BOTTOM)` of the document; the marker, which walks from TOP to
   BOTTOM of the window while the page scrolls, is therefore always on the tick of its value. */

const TOP = 60;
const BOTTOM = 12;

const range = () => Math.max(1, root.scrollHeight - innerHeight);
const progress = () => Math.min(1, Math.max(0, scrollY / range()));

const ruler = document.createElement('div');
ruler.className = 'ruler';
ruler.setAttribute('aria-hidden', 'true');
for (let v = 0; v <= 100; v++) {
  const top = `calc(${TOP}px + ${v / 100} * (100% - ${TOP + BOTTOM}px))`;
  const line = document.createElement('i');
  line.style.top = top;
  if (v % 5 === 0) {
    line.className = 'five';
    const text = document.createElement('b');
    text.style.top = top;
    text.textContent = String(v).padStart(3, '0');
    ruler.append(text);
  }
  ruler.append(line);
}
ruler.addEventListener('click', (event) => {
  const y = event.clientY + scrollY;
  const v = (y - TOP) / (root.scrollHeight - TOP - BOTTOM);
  scrollTo({ top: Math.min(1, Math.max(0, v)) * range() });
});

const shade = document.createElement('div');
shade.className = 'ruler-shade';

const marker = document.createElement('div');
marker.className = 'marker';
marker.setAttribute('aria-hidden', 'true');
marker.innerHTML = '<span class="pc"><i></i><i></i><i></i>%</span>';
const digits = $$('i', marker).map((column) => {
  column.className = 'digit';
  column.textContent = '0\n1\n2\n3\n4\n5\n6\n7\n8\n9';
  return column;
});

document.body.append(shade, ruler, marker);

function drawMarker() {
  const p = progress();
  marker.style.transform = `translateY(${TOP + p * (innerHeight - TOP - BOTTOM)}px)`;
  const percent = String(Math.round(p * 100)).padStart(3, '0');
  digits.forEach((column, i) => {
    column.style.transform = `translateY(${-9 * percent[i]}px)`;
  });
}

/* ------------------------------------------------------------ names of the sections

   Each letter is an element of its own. A name has one of four places: small at the top (passed),
   large (the current section), small at the bottom (still to come), or turned by 90° in the ruler
   next to the line where its section begins. When a name changes its place, its letters set off
   one after the other. */

const SIZE = 34; // font-size and line height of the letters in the style sheet
const SMALL = 16 / SIZE;
const TURNED = 18 / SIZE;
const ROW = 20;
const FIRST = 68; // the first row at the top
const FLIGHT = 460; // ms per letter
const DELAY = 16; // ms between two letters

const stack = document.createElement('nav');
stack.className = 'stack';
stack.setAttribute('aria-label', 'Sections');
stack.innerHTML = '<div class="shade a"></div><div class="shade z"></div>';

const names = $$('.sec').map((section) => {
  const text = section.dataset.name;
  const link = document.createElement('a');
  link.href = `#${section.id}`;
  link.setAttribute('aria-label', text);
  const letters = [...text.toUpperCase()].map((letter) => {
    const span = document.createElement('span');
    span.textContent = letter === ' ' ? '\u00a0' : letter;
    span.setAttribute('aria-hidden', 'true');
    return { span, at: 0, from: null, pose: null };
  });
  stack.append(...letters.map((l) => l.span), link);
  const near = (on) => () => letters.forEach((l) => l.span.classList.toggle('near', on));
  link.addEventListener('pointerenter', near(true));
  link.addEventListener('pointerleave', near(false));
  link.addEventListener('focus', near(true));
  link.addEventListener('blur', near(false));
  return { section, link, letters, width: 0, top: 0, place: '', since: -1e6 };
});
document.body.append(stack);

let edge = 0; // where the names end on the right: at the ruler
let shown = false;

function measure() {
  shown = getComputedStyle(stack).display !== 'none';
  edge = root.clientWidth - 60;
  for (const name of names) {
    name.top = name.section.getBoundingClientRect().top + scrollY;
    if (!shown) continue;
    // letter by letter, so the pairs keep their kerning-free distance in every size
    let x = 0;
    for (const letter of name.letters) {
      letter.at = x;
      x += letter.span.offsetWidth - 1.2;
    }
    name.width = x;
  }
}

/** Where a name belongs at this scroll position: `[place, x, y, scale, angle]`. */
function places() {
  const line = Math.min(300, innerHeight * 0.34);
  let current = 0;
  names.forEach((name, i) => {
    if (name.top - scrollY <= line) current = i;
  });
  if (scrollY >= range() - 2) current = names.length - 1;
  return names.map((name, i) => {
    if (i < current) return ['passed', FIRST + i * ROW, SMALL];
    if (i === current) return ['current', FIRST + 17 + i * ROW - (i ? 0 : 8), 1];
    const divider = name.top - scrollY;
    if (divider < innerHeight - 40) return ['turned', divider + 37, TURNED];
    return ['coming', innerHeight - 44 - (names.length - 1 - i) * ROW, SMALL];
  });
}

function pose(name, letter, [place, y, scale]) {
  return place === 'turned'
    ? { x: edge + 24, y: y + (name.width - letter.at) * scale, scale, angle: -90 }
    : { x: edge - (name.width - letter.at) * scale, y, scale, angle: 0 };
}

const ease = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2);
const mix = (a, b, t) => a + (b - a) * t;

function drawNames(now) {
  let moving = false;
  const targets = places();
  names.forEach((name, i) => {
    const target = targets[i];
    if (name.place !== target[0]) {
      const first = name.place === '';
      name.place = target[0];
      name.since = first || calm.matches ? -1e6 : now;
      for (const letter of name.letters) {
        letter.from = letter.pose;
        letter.span.classList.toggle('on', name.place === 'current');
      }
      if (name.place === 'current') name.link.setAttribute('aria-current', 'true');
      else name.link.removeAttribute('aria-current');
    }
    name.letters.forEach((letter, n) => {
      const to = pose(name, letter, target);
      const t = Math.min(1, Math.max(0, (now - name.since - n * DELAY) / FLIGHT));
      const p = ease(t);
      const at =
        t >= 1 || !letter.from
          ? to
          : {
              x: mix(letter.from.x, to.x, p),
              y: mix(letter.from.y, to.y, p),
              scale: mix(letter.from.scale, to.scale, p),
              angle: mix(letter.from.angle, to.angle, p),
            };
      if (t < 1) moving = true;
      letter.pose = at;
      letter.span.style.transform = `translate(${at.x.toFixed(2)}px, ${at.y.toFixed(2)}px) rotate(${at.angle.toFixed(2)}deg) scale(${at.scale.toFixed(4)})`;
    });
    const [place, y, scale] = target;
    const length = name.width * scale;
    const thick = place === 'current' ? SIZE : ROW;
    Object.assign(
      name.link.style,
      place === 'turned'
        ? { left: `${edge + 20}px`, top: `${y}px`, width: '26px', height: `${length}px` }
        : { left: `${edge - length}px`, top: `${y}px`, width: `${length}px`, height: `${thick}px` },
    );
  });
  return moving;
}

/* ------------------------------------------------------------ one frame for everything that follows the scroll */

let frame = 0;
function draw(now) {
  frame = 0;
  drawMarker();
  if (shown && drawNames(now)) request();
}
function request() {
  frame ||= requestAnimationFrame(draw);
}
function layout() {
  measure();
  request();
}

addEventListener('scroll', request, { passive: true });
addEventListener('resize', layout);
new ResizeObserver(layout).observe(document.body);
document.fonts?.ready.then(layout);
layout();
