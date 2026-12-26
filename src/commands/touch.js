// SPDX-License-Identifier: Apache-2.0
import { describe, match, resolve, tappableAncestor } from '../select.js';
import { label, parseTree, tappable } from '../tree.js';
import { delay, fail } from '../util.js';
import { KEYS, maybeUi, selectorOptions, selectorSource } from './common.js';

/** Screen pixels for x,y given with --shot, i.e. in the last screenshot's pixels. */
function shotPoint(dev, x, y) {
  return dev.fromShot(x, y) || fail('--shot: no screenshot taken yet on this device');
}

async function target(ctx, usage) {
  const sel = ctx.pos.join(' ') || fail(usage);
  const dev = await ctx.device();
  const r = await resolve(sel, selectorSource(dev, { windows: !!ctx.flags.windows }), { forTap: true, ...selectorOptions(ctx.flags) });
  if (ctx.flags.shot) {
    if (r.how !== 'coords') fail('--shot only applies to x,y coordinates');
    const [x, y] = shotPoint(dev, r.x, r.y);
    return { dev, r: { x, y, how: `shot ${r.x},${r.y}` } };
  }
  return { dev, r };
}

/** A label can lie under the keyboard, where a tap types a letter instead. A tap on x,y may mean the key. */
async function notUnderKeyboard(dev, r) {
  if (r.how === 'coords' || r.how.startsWith('shot ')) return;
  const top = await dev.keyboardTop();
  if (top && r.y >= top) fail(`${r.how} @${r.x},${r.y} lies behind the keyboard, which begins at y ${top}: hide-keyboard first, or scroll to it. Nothing was tapped`, 2);
}

export async function tap(ctx) {
  const { dev, r } = await target(ctx, 'usage: adbax tap <text|index|x,y>');
  await notUnderKeyboard(dev, r);
  await dev.tap(r.x, r.y);
  ctx.out(`tapped ${r.how} @${r.x},${r.y}`);
  await maybeUi(ctx);
}

export async function longpress(ctx) {
  const { dev, r } = await target(ctx, 'usage: adbax longpress <text|index|x,y> [--dur ms]');
  await dev.swipe(r.x, r.y, r.x, r.y, +(ctx.flags.dur || 900));
  ctx.out(`long-pressed ${r.how} @${r.x},${r.y}`);
  await maybeUi(ctx);
}

/**
 * Waits until the field that was tapped has the focus. Until then the one before it still has it,
 * and would get the text. The keyboard may have moved the field, or its label may have gone
 * elsewhere, so it is also known by its place among the fields.
 */
async function untilFocused(dev, node, where) {
  const fieldsOf = (n) => { while (n.parent) n = n.parent; const out = []; const walk = (k) => { if (k.editable) out.push(k); k.kids.forEach(walk); }; walk(n); return out; };
  const before = fieldsOf(node);
  const deadline = Date.now() + 3000;
  let has;
  do {
    const d = await dev.dump({ afterAction: true });
    const now = parseTree(d.xml).filter((n) => n.editable);
    has = now.find((n) => n.focused);
    if (has && ((has.x1 <= node.cx && node.cx <= has.x2 && has.y1 <= node.cy && node.cy <= has.y2) ||
      (now.length === before.length && now.indexOf(has) === before.indexOf(node)) ||
      (label(node) && label(has) === label(node)) ||
      (d.head && where && d.head.activity !== where))) return;
    await delay(80);
  } while (Date.now() < deadline);
  if (has) fail(`${JSON.stringify(label(has))} still has the focus, so nothing was typed. Tap the field and type without --into`);
}

/** More keystrokes than that take longer than one request may. A person pastes such a text as well. */
const PASTED = 200;
const quoted = (text) => (text.length > PASTED ? `${JSON.stringify(text.slice(0, 60))}... (${text.length} characters)` : JSON.stringify(text));

/** All of a long text, or an error that says how much. */
async function arrived(dev, text, now) {
  for (let i = 0; i < 20 && !now.includes(text) && await dev.fast(); i++) {
    await delay(100);
    const f = await dev.focus();
    if (f.password) return;
    now = f.text ?? now;
  }
  if (now.includes(text)) return;
  let n = 0;
  while (n < text.length && now.includes(text.slice(0, n + 1))) n++;
  fail(`only ${n} of ${text.length} characters are in the field, which holds ${now.length} now: that is its limit, or the app cuts it off`);
}

export async function type(ctx) {
  const { flags } = ctx;
  const text = ctx.pos.join(' ');
  if (!text && !flags.clear && !flags.set) fail('usage: adbax type <text> [--into <field>] [--clear | --set] [--enter]');
  const dev = await ctx.device();
  let existing = 0;
  if (flags.into) {
    const r = await resolve(String(flags.into), selectorSource(dev), { forTap: true, ...selectorOptions(flags) });
    existing = ((r.node && r.node.text) || '').length;
    const careful = r.node && r.node.editable && await dev.fast();
    const where = careful && await dev.where();
    await dev.tap(r.x, r.y);
    // Tapping a field often starts a new activity; typing before the field
    // has focus loses the first characters into the outgoing window.
    if (!(await dev.waitForInput(3000))) await delay(600);
    if (careful) await untilFocused(dev, r.node, where);
    ctx.out(`focused ${r.how}`);
  }
  if (flags.set) {
    // The whole field in one ACTION_SET_TEXT: no keystrokes, nothing left over from what
    // was there, and no IME in between. For long values, where typing over a selection
    // races the field's own state.
    const now = await dev.setText(text);
    if (now === null) fail('adbax: no editable field has focus; tap it first or use --into');
    if (text.length > PASTED) await arrived(dev, text, now);
    ctx.out(`set ${quoted(text)}` + (now !== text ? `  field reads ${quoted(now)}` : ''));
    return;
  }
  if (flags.clear) {
    await dev.clear(existing);
    // Some fields put back what they held. The keys a person would use empty those.
    for (let i = 0; i < 2 && await dev.fast(); i++) {
      await delay(120);
      const f = await dev.focus();
      if (!f.focused || f.password || !f.text) break;
      if (i) fail(`the field still holds ${JSON.stringify(f.text)} and could not be emptied, so nothing was typed`);
      await dev.shell.clear(f.text.length);
    }
  }
  if (text.length > PASTED && await dev.fast()) {
    const now = await dev.setText(text, { append: true });
    if (now === null) fail('no editable field has focus; tap it first or use --into');
    if (!flags['no-verify']) await arrived(dev, text, now);
    if (flags.enter) await dev.key([66]);
    ctx.out(`typed ${quoted(text)} (in one piece, not keystrokes)${flags.enter ? ' + enter' : ''}`);
    return maybeUi(ctx);
  }
  let via = '';
  const was = text && !flags.enter && !flags['no-verify'] && await dev.fast() ? (await dev.focus()).text : undefined;
  if (text) {
    if (!(await dev.fast()) && /[^\x00-\x7F]/.test(text)) {
      process.stderr.write('adbax: `input text` drops non-ASCII on most builds; check the field.\n');
    }
    via = (await dev.type(text)).via;
  }
  if (flags.enter) await dev.key([66]);
  ctx.out(`typed ${JSON.stringify(text)}` + (via === 'settext' ? ' (set as field text, not keystrokes)' : '') +
    (flags.enter ? ' + enter' : ''));
  if (text && !flags.enter && !flags['no-verify']) {
    let f;
    if (await dev.fast()) {
      // The field tells what it holds a moment after it has it.
      for (let i = 0; i < 10; i++) {
        await delay(100);
        f = await dev.focus();
        if (!f.focused || f.password || (f.text || '').includes(text)) break;
      }
      if (f.focused && !f.password && f.text !== undefined && f.text === was && !f.text.includes(text)) {
        // The keyboard may have pushed the field out of the window, and then another one answers for it.
        const fields = (await dev.tree({ afterAction: true })).filter((n) => n.editable);
        if (fields.some((n) => n.text.includes(text))) {
          ctx.out('  the text is in a field that does not have the focus any more');
          return maybeUi(ctx);
        }
        if (!fields.some((n) => n.focused)) {
          ctx.out('  the field has left the screen, so nobody can see from here whether the text is in it: scroll to it and look');
          return maybeUi(ctx);
        }
        fail(`the field holds the same as before (${JSON.stringify(f.text)}), the text did not arrive`);
      }
    } else {
      await delay(400);
      f = await dev.focus();
    }
    if (f && f.focused && f.text && f.text !== text && !f.password) {
      ctx.out(`  field now reads ${JSON.stringify(f.text)}` + (f.text.length < text.length ? '  <- short, retry with --clear' : ''));
    }
  }
  await maybeUi(ctx);
}

export async function key(ctx) {
  if (!ctx.pos.length) fail(`usage: adbax key <name|number|KEYCODE_*>...   (${Object.keys(KEYS).join(' ')})`);
  const codes = ctx.pos.map((k) => {
    const lk = k.toLowerCase();
    if (KEYS[lk] !== undefined) return KEYS[lk];
    if (/^\d+$/.test(k)) return +k;
    if (/^KEYCODE_\w+$/i.test(k)) return k.toUpperCase();
    return fail('unknown key: ' + k);
  });
  const dev = await ctx.device();
  await dev.key(codes, { long: !!ctx.flags.long });
  ctx.out('key ' + ctx.pos.join(' '));
  await maybeUi(ctx);
}

function namedKey(code, name) {
  return async (ctx) => {
    await (await ctx.device()).key([code]);
    ctx.out(name);
    await maybeUi(ctx);
  };
}
export const back = namedKey(4, 'back');

/**
 * Closes the soft keyboard if one is showing, and does nothing otherwise. A bare
 * `adbax back` closes the keyboard when it is up and leaves the screen when it is not,
 * which turns a "hide the keyboard" step into a navigation bug.
 */
export async function hideKeyboard(ctx) {
  const dev = await ctx.device();
  if (await dev.keyboardUp()) {
    await dev.key([4]);
    ctx.out('keyboard hidden');
  } else {
    ctx.out('no keyboard');
  }
  await maybeUi(ctx);
}
export const home = namedKey(3, 'home');
export const recents = namedKey(187, 'recents');

export async function swipe(ctx) {
  const { flags } = ctx;
  const a = ctx.pos[0] || fail('usage: adbax swipe <up|down|left|right|x1,y1,x2,y2> [--dur ms] [--in <sel>]');
  const dur = +(flags.dur || 300);
  const dev = await ctx.device();
  let pts;
  if (a.split(',').length === 4) {
    pts = a.split(',').map((v) => +v.trim());
    if (flags.shot) pts = [...shotPoint(dev, pts[0], pts[1]), ...shotPoint(dev, pts[2], pts[3])];
  } else if (!['up', 'down', 'left', 'right'].includes(a)) {
    fail(`swipe: ${a}? Use up, down, left, right or x1,y1,x2,y2.`);
  } else if (flags.in) {
    const n = match(await dev.tree(), String(flags.in), { regex: !!flags.re })[0] || fail(`no node for --in ${flags.in}`);
    const mx = n.cx;
    const my = n.cy;
    const padY = Math.round(n.h * 0.2);
    const padX = Math.round(n.w * 0.15);
    pts = { up: [mx, n.y2 - padY, mx, n.y1 + padY], down: [mx, n.y1 + padY, mx, n.y2 - padY],
      left: [n.x2 - padX, my, n.x1 + padX, my], right: [n.x1 + padX, my, n.x2 - padX, my] }[a];
  } else {
    const { width: W, height: H } = await dev.screenSize();
    // "swipe up" is the finger going up, i.e. scrolling down the content.
    const r = Math.round;
    pts = { up: [r(W / 2), r(H * 0.75), r(W / 2), r(H * 0.28)], down: [r(W / 2), r(H * 0.28), r(W / 2), r(H * 0.75)],
      left: [r(W * 0.85), r(H / 2), r(W * 0.15), r(H / 2)], right: [r(W * 0.15), r(H / 2), r(W * 0.85), r(H / 2)] }[a];
  }
  await dev.swipe(...pts, dur);
  ctx.out(`swipe ${pts.join(' ')} ${dur}`);
  // What follows a finger moves while the finger does, so a swipe that moved nothing is known soon.
  await maybeUi(ctx, { changeWithin: 800 });
}

export async function scrollTo(ctx) {
  const { flags } = ctx;
  const q = ctx.pos.join(' ') || fail('usage: adbax scroll-to <text> [--max 30] [--dir up|down] [--tap]');
  const max = +(flags.max || 30);
  let contentUp = flags.dir === 'up';
  const dev = await ctx.device();
  const seen = (nodes) => nodes.map((n) => `${n.text}|${n.desc}|${n.x1},${n.y1}`).join('\n');
  let last = '';
  let i = 0;
  // A drag that moves nothing is not the end yet: a slider, a chart or a list inside the list may have taken it, so
  // it is made again at the edge. Then the other way, if none was asked for: the label may be above.
  let edge = false;
  let turned = Boolean(flags.dir);
  for (; i <= max; i++) {
    const nodes = await dev.tree({ afterAction: i > 0 });
    const hits = match(nodes, q, { regex: !!flags.re });
    if (hits.length) {
      dev.saveRows(nodes);
      const n = hits[0];
      ctx.out(`found after ${i} swipe(s): ${describe(n)} @${n.cx},${n.cy}`);
      if (flags.tap) {
        const t = tappable(n) ? n : tappableAncestor(n);
        await dev.tap(t.cx, t.cy);
        ctx.out(`tapped it @${t.cx},${t.cy}`);
      }
      return maybeUi(ctx);
    }
    const now = seen(nodes);
    if (i === max) break;
    if (now !== last) edge = false;
    else if (!edge) edge = true;
    else if (!turned) { turned = true; edge = false; contentUp = !contentUp; } else break;
    last = now;
    // A pager lies around the list, is as large and scrolls the other way: the innermost one of the large ones.
    const large = nodes.filter((n) => n.scrollable && n.h > 200).sort((a, b) => b.h * b.w - a.h * a.w);
    const sc = large.filter((n) => n.h * n.w > 0.6 * large[0].h * large[0].w).at(-1);
    let x, top, bottom;
    if (sc) {
      const pad = Math.round(sc.h * 0.2);
      [x, top, bottom] = [sc.cx, sc.y1 + pad, sc.y2 - pad];
    } else {
      const { width: W, height: H } = await dev.screenSize();
      [x, top, bottom] = [Math.round(W / 2), Math.round(H * 0.28), Math.round(H * 0.75)];
    }
    if (edge) x = (sc ? sc.x2 : 2 * x) - 14;
    // Dragged, not flung: a list that rolls on stops somewhere else each time.
    if (contentUp) await dev.swipe(x, top, x, bottom, 300, 150);
    else await dev.swipe(x, bottom, x, top, 300, 150);
  }
  fail(`${JSON.stringify(q)} not found after ${i} swipes${i < max ? `, the list ends there${flags.dir ? '' : ' both ways'},` : ''} on ${await dev.where()}`, 2);
}

/** `accept(nodes, hits)` can ask for more than the label: `batch` does, where it was there all along. */
export async function wait(ctx, accept = () => true) {
  const { flags } = ctx;
  const q = ctx.pos.join(' ') || fail('usage: adbax wait <text> [--timeout 15] [--gone]');
  const dev = await ctx.device();
  const hits = (nodes) => match(nodes, q, { regex: !!flags.re });
  const nodes = await dev.until((n) => {
    const found = hits(n);
    return !!flags.gone === !found.length && accept(n, found);
  }, +(flags.timeout || 15) * 1000, { windows: !!flags.windows });
  if (nodes) {
    dev.saveRows(nodes);
    const hit = hits(nodes)[0];
    ctx.out(hit ? `ready: ${describe(hit)} @${hit.cx},${hit.cy}` : `gone: ${JSON.stringify(q)}`);
    return maybeUi(ctx);
  }
  fail(`timed out waiting for ${JSON.stringify(q)}${flags.gone ? ' to disappear' : ''} on ${await dev.where()}`, 2);
}
