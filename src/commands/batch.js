// SPDX-License-Identifier: Apache-2.0
import { AdbaxError, delay, fail } from '../util.js';
import { parseArgs } from '../args.js';
import { match } from '../select.js';
import { label } from '../tree.js';
import { rowsOf, showUi } from './common.js';
import { wait } from './touch.js';

const USAGE = `usage: adbax batch '<step> [=> <condition>]' ...     (or one step per line on stdin)

  adbax batch 'tap "Add drink" => "Volume"' 'type 0.5 --into Volume' 'tap Save => "Drink saved"'

  A step is any adbax command. A condition is what \`adbax wait\` takes: a label, and --gone, --re
  or --timeout. --changed is met when the screen shows something else than before the step.
  Name what only the next screen shows: what was so before the step already proves nothing. It
  counts once the screen has changed, and a text that already stood in a field never does.
  A tap, long press, back or deeplink without a condition has 2 s to change the screen, or the
  batch stops; \`=> --same\` lets it go on.
  Stops at the first step or condition that fails and shows the screen there. --quiet leaves out
  the last screen of a batch that went through.`;

/** Steps that change the screen, so that "nothing happened" is worth a word. */
const ACTIONS = new Set(['tap', 'longpress', 'press', 'type', 'text', 'key', 'back', 'home', 'recents', 'swipe',
  'scroll-to', 'launch', 'start', 'deeplink', 'hide-keyboard']);
/** Those after which the next step would act on the wrong screen when nothing has happened. */
const LEADS = new Set(['tap', 'longpress', 'press', 'back', 'deeplink']);

/** Splits a line like a shell does, without expansions. `=>` outside quotes becomes ARROW. */
const ARROW = Symbol('=>');
export function words(line) {
  const out = [];
  let word = null;
  let quote = '';
  let quoted = false;
  const end = () => {
    if (word !== null) out.push(word === '=>' && !quoted ? ARROW : word);
    word = null;
    quoted = false;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && /["\\]/.test(line[i + 1] || '')) word += line[++i];
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      quoted = true;
      word ??= '';
    } else if (c === '\\' && i + 1 < line.length) word = (word ?? '') + line[++i];
    else if (/\s/.test(c)) end();
    else word = (word ?? '') + c;
  }
  if (quote) fail(`unclosed ${quote} in: ${line}`);
  end();
  return out;
}

function parseStep(line) {
  const parts = [[]];
  for (const w of words(line)) {
    if (w === ARROW) parts.push([]);
    else parts[parts.length - 1].push(w);
  }
  const [argv, ...conditions] = parts;
  if (conditions.some((c) => !c.length)) fail(`=> without a condition in: ${line}`);
  return { line, ...parseArgs(argv), conditions: conditions.map((c) => {
    const { cmd, pos, flags } = parseArgs(['wait', ...c]);
    if (!pos.length && !flags.changed && !flags.same) fail(`=> without a label in: ${line}`);
    return { cmd, pos, flags, text: c.join(' ') };
  }) };
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  let s = '';
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

/**
 * What a condition has to show beyond its label when it was met before the step already:
 * another screen, and not only the text that stood in a field then. Undefined when it was not.
 * `weak` on it says whether what met it is the very thing that was there before.
 */
function sameAsBefore(c, earlier, before) {
  const q = c.pos.join(' ');
  const hits = (nodes) => match(nodes, q, { regex: !!c.flags.re });
  if (!!c.flags.gone !== !hits(before).length) return undefined;
  // "Saving", then "Saving --gone": it was there in between.
  if (c.flags.gone && earlier.some((e) => !e.flags.gone && e.pos.join(' ') === q)) return undefined;
  const rows = rowsOf(before);
  const kindOf = (n) => `${n.cls} ${label(n)}`;
  const were = new Set(hits(before).map(kindOf));
  const fields = new Set(before.filter((n) => n.editable && n.text).map((n) => n.text));
  const accept = (nodes, found) => {
    accept.weak = !!c.flags.gone || !found.some((n) => !were.has(kindOf(n)));
    return rowsOf(nodes) !== rows && (!!c.flags.gone || found.some((n) => !(n.editable && fields.has(n.text))));
  };
  return accept;
}

/** A tap on the choice that is made already changes nothing, and rightly so. */
function chosen(s, before) {
  if (s.cmd !== 'tap') return false;
  for (let n = match(before, s.pos.join(' '), { regex: !!s.flags.re, preferTappable: true })[0]; n; n = n.parent) {
    if (n.checkable || n.selected) return !!(n.checked || n.selected);
  }
  return false;
}

export async function batch(ctx) {
  const lines = (ctx.pos.length ? ctx.pos : (await readStdin()).split('\n'))
    .map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!lines.length) fail(USAGE);
  // All of them before the first one runs: a typo in step 5 must not leave steps 1 to 4 done.
  const steps = lines.map(parseStep);
  for (const s of steps) {
    if (s.cmd !== 'pause' && (!ctx.commands[s.cmd] || s.cmd === 'batch')) fail(`unknown step: ${s.line}`);
    if (s.cmd === 'pause' && !(+s.pos[0] >= 0)) fail(`pause takes milliseconds: ${s.line}`);
    if (s.flags.serial) fail(`-s goes before the steps: ${s.line}`);
  }

  const dev = await ctx.device();
  const sub = (s) => ({ ...ctx, pos: s.pos, flags: s.flags, out: (t) => ctx.out('  ' + t.replace(/\n/g, '\n  ')) });
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    ctx.out(`${i + 1}/${steps.length}  ${s.line}`);
    let doing = s.line;
    try {
      if (s.cmd === 'pause') { await delay(+s.pos[0]); continue; }
      const acts = ACTIONS.has(s.cmd);
      const before = acts || s.conditions.length ? await dev.tree() : [];
      const other = (nodes) => rowsOf(nodes) !== rowsOf(before);
      dev.settle = s.flags.settle ?? ctx.flags.settle;
      await ctx.commands[s.cmd](sub(s));
      for (const [k, c] of s.conditions.entries()) {
        doing = '=> ' + c.text;
        if (c.flags.same) continue;
        if (c.flags.changed) {
          const seconds = +(c.flags.timeout || 5);
          if (!(await dev.until(other, seconds * 1000))) fail(`the screen still shows the same after ${seconds} s`);
          continue;
        }
        const accept = sameAsBefore(c, s.conditions.slice(0, k), before);
        try {
          await wait(sub({ ...c, flags: { timeout: ctx.flags.timeout || 10, ...c.flags, ui: false } }), accept);
        } catch (e) {
          if (accept && typeof e.code === 'number') e.message += '. It was so before the step already, so name what only the next screen shows';
          throw e;
        }
        if (accept && accept.weak) ctx.out('  (that was so before the step already: the screen has changed, but this does not show that the step worked)');
      }
      const leads = LEADS.has(s.cmd);
      if (acts && !s.conditions.length && !(leads ? await dev.until(other, 2000) : other(await dev.tree({ afterAction: true })))) {
        if (leads && i + 1 < steps.length && !chosen(s, before)) {
          fail('nothing on the screen has changed for 2 s. If the app is slow, name what comes: => "Label". If nothing has to change: => --same');
        }
        ctx.out('  (the screen shows the same as before)');
      }
    } catch (e) {
      if (typeof e.code !== 'number') throw e;
      ctx.out(`\nFAILED at ${i + 1}/${steps.length}  ${doing}\n  ${e.message}` +
        (i + 1 < steps.length ? `\n  not run: ${steps.slice(i + 1).map((x) => x.line).join(' | ')}` : ''));
      await showUi({ ...ctx, flags: {} }).catch((x) => ctx.out(`  no screen: ${x.message}`));
      throw new AdbaxError(`batch stopped at step ${i + 1} of ${steps.length}`, e.code);
    }
  }
  if (!ctx.flags.quiet && steps.at(-1).cmd !== 'ui') await showUi({ ...ctx, flags: {} }, { afterAction: true });
}
