// SPDX-License-Identifier: Apache-2.0
import { AdbaxError, delay, fail } from '../util.js';
import { parseArgs } from '../args.js';
import { interesting, parseTree, renderRow } from '../tree.js';
import { showUi } from './common.js';
import { wait } from './touch.js';

const USAGE = `usage: adbax batch '<step> [=> <condition>]' ...     (or one step per line on stdin)

  adbax batch 'tap "Add drink" => "Volume"' 'type 0.5 --into Volume' 'tap Save => Saving --gone => "Today"'

  A step is any adbax command. A condition is what \`adbax wait\` takes: a label, and --gone, --re
  or --timeout. --changed is met when the screen shows something else than before the step.
  Stops at the first step or condition that fails and shows the screen there. --quiet leaves out
  the last screen of a batch that went through.`;

/** Steps that change the screen, so that "nothing happened" is worth a word. */
const ACTIONS = new Set(['tap', 'longpress', 'press', 'type', 'text', 'key', 'back', 'home', 'recents', 'swipe',
  'scroll-to', 'launch', 'start', 'deeplink', 'hide-keyboard']);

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
    if (!pos.length && !flags.changed) fail(`=> without a label in: ${line}`);
    return { cmd, pos, flags, text: c.join(' ') };
  }) };
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  let s = '';
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

const rowsOf = (xml) => interesting(parseTree(xml)).map((n) => renderRow(n, 0)).join('\n');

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
      // A condition on a label says it all; only then is the read before the step not needed.
      const compare = s.conditions.length ? s.conditions.some((c) => c.flags.changed) : acts && !s.flags.ui;
      const before = compare ? rowsOf((await dev.dump()).xml) : '';
      dev.settle = s.flags.settle ?? ctx.flags.settle;
      await ctx.commands[s.cmd](sub(s));
      for (const c of s.conditions) {
        doing = '=> ' + c.text;
        if (c.flags.changed) {
          const seconds = +(c.flags.timeout || 5);
          if (!(await dev.until((nodes) => interesting(nodes).map((n) => renderRow(n, 0)).join('\n') !== before, seconds * 1000))) {
            fail(`the screen still shows the same after ${seconds} s`);
          }
        } else await wait(sub({ ...c, flags: { timeout: ctx.flags.timeout || 10, ...c.flags, ui: false } }));
      }
      if (compare && !s.conditions.length && rowsOf((await dev.dump({ afterAction: true })).xml) === before) {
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
  if (!ctx.flags.quiet) await showUi({ ...ctx, flags: {} }, { afterAction: true });
}
