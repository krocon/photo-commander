// A headless Chrome of its own, driven over the DevTools protocol. Needs Node 22 (WebSocket)
// and an installed Chrome or Chromium; no package. Used by shots.mjs.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CANDIDATES = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Starts Chrome with an empty profile; `close()` ends it and removes the profile. */
export async function launch() {
  const binary = CANDIDATES.find((path) => path && existsSync(path));
  if (!binary) throw new Error('No Chrome found: set CHROME=/path/to/chrome');
  const profile = await mkdtemp(join(tmpdir(), 'pc-shots-'));
  const child = spawn(
    binary,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      '--force-color-profile=srgb',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const address = await new Promise((found, failed) => {
    let text = '';
    child.stderr.on('data', (chunk) => {
      text += chunk;
      const match = /DevTools listening on (ws:\S+)/.exec(text);
      if (match) found(match[1]);
    });
    child.on('exit', (code) => failed(new Error(`Chrome ended (${code}): ${text}`)));
  });

  const socket = new WebSocket(address);
  await new Promise((open, failed) => {
    socket.onopen = open;
    socket.onerror = failed;
  });
  let last = 0;
  const waiting = new Map();
  const listeners = new Set();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (!message.id) return listeners.forEach((listen) => listen(message));
    const { done, failed } = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) failed(new Error(message.error.message));
    else done(message.result);
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((done, failed) => {
      waiting.set(++last, { done, failed });
      socket.send(JSON.stringify({ id: last, method, params, sessionId }));
    });

  async function page() {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    return new Page((method, params) => send(method, params, sessionId), (listen) =>
      listeners.add((message) => message.sessionId === sessionId && listen(message)),
    ).init();
  }

  async function close() {
    const ended = new Promise((done) => child.on('exit', done));
    child.kill();
    await ended;
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  return { page, close, pid: child.pid };
}

const KEYS = {
  Enter: [13, '\r'],
  Escape: [27],
  End: [35],
  Home: [36],
  ArrowLeft: [37],
  ArrowUp: [38],
  ArrowRight: [39],
  ArrowDown: [40],
  Tab: [9],
};

class Page {
  /** Errors, warnings and failed requests of the page. */
  problems = [];
  /** Addresses of all requests. */
  requests = [];

  constructor(send, listen) {
    this.send = send;
    listen(({ method, params }) => {
      if (method === 'Runtime.exceptionThrown') {
        this.problems.push(params.exceptionDetails.exception?.description ?? 'exception');
      }
      if (method === 'Runtime.consoleAPICalled' && /error|warning/.test(params.type)) {
        this.problems.push(params.args.map((a) => a.value ?? a.description).join(' '));
      }
      if (method === 'Log.entryAdded' && /error|warning/.test(params.entry.level)) {
        this.problems.push(`${params.entry.text} ${params.entry.url ?? ''}`);
      }
      if (method === 'Network.requestWillBeSent') this.requests.push(params.request.url);
    });
  }

  async init() {
    for (const domain of ['Page', 'Runtime', 'Log', 'Network']) await this.send(`${domain}.enable`);
    return this;
  }

  /** Size of the window in CSS pixels; `scale` device pixels each. */
  size(width, height, scale = 1, mobile = false) {
    return this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: scale,
      mobile,
    });
  }

  touch(on) {
    return this.send('Emulation.setTouchEmulationEnabled', { enabled: on, maxTouchPoints: 5 });
  }

  media(features) {
    return this.send('Emulation.setEmulatedMedia', {
      features: Object.entries(features).map(([name, value]) => ({ name, value })),
    });
  }

  async goto(url) {
    await this.send('Page.navigate', { url });
    await this.until(`location.href !== 'about:blank' && document.readyState === 'complete'`);
  }

  async eval(expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? expression);
    return result.value;
  }

  /** Waits until the expression is true. */
  async until(expression, timeout = 60_000) {
    const end = Date.now() + timeout;
    for (;;) {
      if (await this.eval(`Boolean(${expression})`).catch(() => false)) return;
      if (Date.now() > end) throw new Error(`Still not true after ${timeout} ms: ${expression}`);
      await sleep(100);
    }
  }

  async key(key, modifiers = 0) {
    const [code, text] = KEYS[key] ?? [key.toUpperCase().charCodeAt(0), key];
    const event = {
      key,
      code: /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : /^\d$/.test(key) ? `Digit${key}` : key,
      windowsVirtualKeyCode: code,
      modifiers,
    };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', text, ...event });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    await sleep(60);
  }

  async mouse(x, y, click = false, button = 'left') {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    if (!click) return;
    const press = { x, y, button, clickCount: 1 };
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...press });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...press });
  }

  /** What is in the window, as PNG. */
  async shot(path) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(path, Buffer.from(data, 'base64'));
  }
}
