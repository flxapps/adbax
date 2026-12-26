// SPDX-License-Identifier: Apache-2.0
import { Adb } from './adb.js';
import { ServerBackend, ServerUnavailable } from './backends/server.js';
import { ShellBackend } from './backends/shell.js';
import { interesting, parseTree, rowRecord, screenInfo } from './tree.js';
import { cachePath, delay, readJson, serialKey, writeJson } from './util.js';

/**
 * One device, and the backend that talks to it: the on-device server when it
 * runs there, `adb shell` otherwise. Commands go through this and never pick a
 * backend themselves.
 */
export class Device {
  constructor(serial, { server = true, settle } = {}) {
    this.serial = serial;
    this.adb = new Adb(serial);
    this.server = new ServerBackend(this.adb);
    this.shell = new ShellBackend(this.adb, async () => {
      if (!(await this.server.pid())) return false;
      await this.server.stop();
      return true;
    });
    this.useServer = server;
    this.settle = settle;
    this.chosen = null;
  }

  async backend() {
    if (this.chosen) return this.chosen;
    if (this.useServer) {
      try {
        await this.server.ensure();
        return (this.chosen = this.server);
      } catch (e) {
        if (!(e instanceof ServerUnavailable)) throw e;
        this.fallBack(e);
      }
    }
    return (this.chosen = this.shell);
  }

  fallBack(e) {
    process.stderr.write(`adbax: no on-device server (${e.message}); every read takes 2 s until it runs again\n`);
    this.chosen = this.shell;
  }

  /** Runs `fn` on the backend, and on the shell instead when the server is lost on the way. */
  async on(fn) {
    const b = await this.backend();
    try {
      return await fn(b);
    } catch (e) {
      if (b !== this.server || !(e instanceof ServerUnavailable)) throw e;
      this.fallBack(e);
      return fn(this.shell);
    }
  }

  async fast() {
    return (await this.backend()) === this.server;
  }

  /**
   * The tree as XML, once the screen has settled. The server knows by itself
   * whether an action came before and how the screen reacts to it (Screen.java).
   * The shell knows nothing, so `afterAction` is a fixed sleep there, on top of
   * the second uiautomator waits.
   */
  async dump({ afterAction = false, windows = false } = {}) {
    return this.on((b) => {
      if (b === this.server) {
        return b.dump({ settle: +(this.settle || 0), timeout: afterAction ? 3000 : 2000, windows });
      }
      if (windows) process.stderr.write('adbax: --windows needs the on-device server; showing the active window only\n');
      return b.dump({ settle: this.settle !== undefined ? +this.settle : afterAction ? 700 : 0 });
    });
  }

  /**
   * The settled screen after an action, which gets `ms` to become another one than the
   * action found. Where it did not, `head.unchanged` says so.
   */
  async answer(ms = 2000, opts = {}) {
    const deadline = Date.now() + ms;
    for (;;) {
      const d = await this.dump({ afterAction: true, ...opts });
      const left = deadline - Date.now();
      if (!d.head || !d.head.unchanged || left <= 0) return d;
      await this.on((b) => (b === this.server ? b.next(d.head.seq, { wait: Math.min(500, left) }) : null));
    }
  }

  /**
   * Reads until `test(nodes)` holds on a settled screen or the time is up.
   * Resolves the nodes, or null. On the server every accessibility event brings
   * the next read, so this ends right after the screen gets there. Without `ms` it
   * waits up to 2 s after the last action, and not at all when there was none.
   */
  async until(test, ms, opts = {}) {
    const started = Date.now();
    let d = await this.dump(opts);
    if (ms === undefined) {
      const since = d.head ? d.head.sinceInputMs : -1;
      ms = since < 0 ? 0 : Math.max(0, 2000 - since);
    }
    const deadline = started + ms;
    for (;;) {
      const nodes = parseTree(d.xml);
      if (test(nodes)) return nodes;
      const left = deadline - Date.now();
      if (left <= 0) return null;
      if (!d.head) {
        await delay(Math.min(600, left));
        d = await this.dump(opts);
        continue;
      }
      const seen = d;
      d = await this.on((b) => (b === this.server ? b.next(seen.head.seq, { wait: Math.min(500, left), ...opts }) : b.dump()));
      // Seen in passing does not count: it may be on its way in or out.
      if (d.head && test(parseTree(d.xml))) d = await this.dump(opts);
    }
  }

  async tree(opts) {
    const { xml } = await this.dump(opts);
    return parseTree(xml);
  }

  tap(x, y) { return this.on((b) => b.tap(x, y)); }
  swipe(x1, y1, x2, y2, ms, hold) { return this.on((b) => b.swipe(x1, y1, x2, y2, ms, hold)); }
  key(codes, opts) { return this.on((b) => b.key(codes, opts)); }
  type(text) { return this.on((b) => b.type(text)); }

  /** The field with input focus: {focused, editable, text, password}, or null if unknown. */
  async focus() {
    const b = await this.backend();
    if (b === this.server) return b.focus();
    const f = (await this.tree()).find((n) => n.focused && n.editable);
    return f ? { focused: true, editable: true, text: f.text, password: f.password } : { focused: false };
  }

  /** Empties the focused field; ACTION_SET_TEXT where possible, a run of DELs where not. */
  async clear(existingLength = 0) {
    const b = await this.backend();
    if (b === this.server && (await b.clear())) return;
    await this.shell.clear(existingLength);
  }

  /** Replaces the focused field's text, or adds to it. The field's text afterwards, or null without one. */
  async setText(text, { append = false } = {}) {
    const b = await this.backend();
    if (b === this.server) {
      try { return (await b.request({ cmd: 'settext', text, append })).head.text ?? text; } catch (e) { if (process.env.ADBAX_DEBUG) console.error(e); return null; }
    }
    if (!append) await this.shell.clear(4096);
    await this.shell.type(text);
    return text;
  }

  /**
   * Of the settled screen, or a picture right after a tap would catch the way there.
   * `now` takes it as it is. A surface that draws all the time costs up to a second.
   */
  screenshot({ now = false, ...opts } = {}) {
    return this.on(async (b) => {
      const d = b === this.server && !now ? await b.dump({ settle: +(this.settle || 0), timeout: 1000 }) : null;
      return { ...await b.screenshot(opts), unchanged: !!d && !!d.head.unchanged };
    });
  }

  async keyboardUp() {
    const o = await this.adb.shell('dumpsys input_method | grep -E "mInputShown|mServedView" | head -3', { soft: true });
    return /mInputShown=true/.test(o);
  }

  /**
   * Where the soft keyboard begins, or 0 while none is up. Only a field with the focus brings one, which
   * the server knows in a few ms; the shell would need a second more a tap, so there it is not asked.
   */
  async keyboardTop() {
    if (!(await this.fast())) return 0;
    const f = await this.focus();
    if (!f.focused || !f.editable) return 0;
    let window = ''; // stands on the root of each window alone
    const keys = parseTree((await this.dump({ windows: true })).xml)
      .filter((n) => { window = n.window || window; return window === 'input-method' && n.clickable && n.w > 0 && n.h > 0; });
    return keys.length > 5 ? Math.min(...keys.map((n) => n.y1)) : 0;
  }

  /** Waits for a soft keyboard or an editable field with focus, whichever the device reports. */
  async waitForInput(ms = 3000) {
    const deadline = Date.now() + ms;
    const fast = await this.fast();
    while (Date.now() < deadline) {
      if (fast) {
        const f = await this.server.focus();
        if (f.focused && f.editable) return true;
      } else if (await this.keyboardUp()) {
        await delay(250);
        return true;
      }
      await delay(fast ? 80 : 200);
    }
    return false;
  }

  /**
   * "package/Activity" on top. From the server when it runs (a few ms), from
   * dumpsys otherwise (60-200 ms).
   */
  async where() {
    if (this.chosen === this.server) {
      const a = await this.server.activity().catch(() => null);
      if (a) return a;
    }
    // `dumpsys window displays` is the cheap section; Android 8 and older only
    // print mCurrentFocus in the full dump.
    let w = (await this.adb.shell('dumpsys window displays 2>/dev/null | grep -m1 mCurrentFocus', { soft: true })).trim();
    if (!w) w = (await this.adb.shell('dumpsys window 2>/dev/null | grep -m1 mCurrentFocus', { soft: true })).trim();
    const m = w.match(/([\w.]+)\/([\w.$]+)/);
    return m ? `${m[1]}/${m[2]}` : (w || '?');
  }

  /** The screen as currently rotated: a landscape game is wider than it is tall. */
  async screenSize(xml) {
    const info = xml ? screenInfo(xml) : {};
    if (info.width) return { width: info.width, height: info.height };
    if ((await this.fast()) && this.server.info && this.server.info.width) {
      return { width: this.server.info.width, height: this.server.info.height };
    }
    const cur = (await this.adb.shell("dumpsys window displays 2>/dev/null | grep -m1 -o 'cur=[0-9]*x[0-9]*'", { soft: true })).match(/(\d+)x(\d+)/);
    if (cur) return { width: +cur[1], height: +cur[2] };
    // `wm size` is the physical, unrotated size.
    const m = (await this.adb.shell('wm size', { soft: true })).match(/(\d+)x(\d+)(?![\s\S]*\d+x\d+)/);
    return m ? { width: +m[1], height: +m[2] } : { width: 1080, height: 1920 };
  }

  // The rows of the last `ui`, so `tap 3` can skip a fresh dump.
  get rowsFile() {
    return cachePath(`ui-${serialKey(this.serial)}.json`);
  }

  saveRows(nodes, all = false) {
    const rows = interesting(nodes, all);
    writeJson(this.rowsFile, rows.map(rowRecord));
    return rows;
  }

  lastRows() {
    return readJson(this.rowsFile);
  }

  // The last screenshot's size, so `--shot` can map its pixels to the screen.
  get shotFile() {
    return cachePath(`shot-${serialKey(this.serial)}.json`);
  }

  saveShot(info) {
    writeJson(this.shotFile, info);
  }

  /** Maps a point in the last screenshot's pixels to screen pixels. */
  fromShot(x, y) {
    const s = readJson(this.shotFile);
    if (!s) return null;
    return [Math.round(x * s.deviceWidth / s.width), Math.round(y * s.deviceHeight / s.height)];
  }
}
