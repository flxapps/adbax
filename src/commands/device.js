// SPDX-License-Identifier: Apache-2.0
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { adbRaw, emulatorBinary, listDevices, pinSerial, pinnedSerial, runEmulatorSync } from '../adb.js';
import { cachePath, delay, fail } from '../util.js';

export async function devices(ctx) {
  const list = await listDevices();
  if (!list.length) return ctx.out('no devices');
  const pin = pinnedSerial();
  for (const d of list) ctx.out(`${d.serial === pin ? '*' : ' '} ${d.serial.padEnd(22)} ${d.state.padEnd(10)} ${d.model}`);
}

export async function use(ctx) {
  const s = ctx.pos[0];
  if (!s || s === '-') {
    pinSerial(null);
    return ctx.out('device pin cleared');
  }
  pinSerial(s);
  ctx.out('pinned ' + s);
}

export async function avds(ctx) {
  ctx.out(runEmulatorSync(['-list-avds']).trim());
}

/** The serial of an emulator that already runs [avd], or null. */
async function runningAs(avd) {
  for (const d of await listDevices()) {
    if (!d.serial.startsWith('emulator-') || d.state !== 'device') continue;
    const name = (await adbRaw(['-s', d.serial, 'emu', 'avd', 'name'], { soft: true, timeout: 10_000 }))
      .split(/\r?\n/)[0].trim();
    if (name === avd) return d.serial;
  }
  return null;
}

/**
 * A Mac short of memory starves the guest until system_server dies or System UI
 * stops responding, which looks like the emulator crashing. Says so before a
 * boot, with what usually holds the memory.
 */
function warnHostMemory() {
  if (process.platform !== 'darwin') return;
  const free = Number((/(\d+)%/.exec(spawnSync('memory_pressure', ['-Q'], { encoding: 'utf8' }).stdout || '') || [])[1]);
  const swap = /total = ([\d.]+)M\s+used = ([\d.]+)M/.exec(
    spawnSync('sysctl', ['-n', 'vm.swapusage'], { encoding: 'utf8' }).stdout || '');
  // macOS sizes its swap files to what it uses, so only the free share says
  // whether memory is short; swap goes into the message for scale.
  if (!(free < 20)) return;
  process.stderr.write(
    `adbax: the Mac is short of memory (${free}% free` +
    `${swap ? `, swap ${Math.round(swap[2])} of ${Math.round(swap[1])} MB` : ''}), so the emulator may ANR or ` +
    'lose system_server. Idle Gradle daemons are the usual cause (`./gradlew --status`, then `--stop`), ' +
    'then a second emulator or Android Studio.\n');
}

/** The guest's CPU counters: idle (idle and iowait) and total jiffies. */
async function cpuTimes(serial) {
  const line = (await adbRaw(['-s', serial, 'shell', 'head', '-1', '/proc/stat'], { soft: true })).trim();
  const n = line.split(/\s+/).slice(1).map(Number);
  if (n.length < 5 || n.some((x) => !Number.isFinite(x))) return null;
  return { idle: n[3] + n[4], total: n.reduce((a, b) => a + b, 0) };
}

/**
 * Waits until the guest's CPU is at least half idle in two 3 s windows running,
 * 120 s at most. Right after sys.boot_completed the system still compiles and
 * starts its services; a tap then is what ends in "isn't responding". The load
 * average cannot tell, since it starts at 0 with the boot and lags a minute.
 */
async function settle(serial) {
  let calm = 0;
  let last = await cpuTimes(serial);
  for (let i = 0; i < 40 && last; i++) {
    await delay(3000);
    const now = await cpuTimes(serial);
    if (!now) return;
    const total = now.total - last.total;
    calm = total > 0 && (now.idle - last.idle) / total >= 0.5 ? calm + 1 : 0;
    if (calm >= 2) return;
    last = now;
  }
}

/**
 * What an unattended run needs: no ANR or crash dialog over the screen (the
 * system kills the app instead and logs it, see `adbax crash` and `log`), the
 * screen kept on, and the keyguard dismissed.
 */
async function prepare(serial) {
  await adbRaw(['-s', serial, 'shell',
    'settings put global hide_error_dialogs 1; svc power stayon true; input keyevent 82'], { soft: true });
}

/**
 * Boots an AVD, waits for sys.boot_completed and for the load to settle,
 * prepares it for unattended use and pins it. One that already runs is reused.
 */
export async function boot(ctx) {
  const { flags } = ctx;
  const avd = ctx.pos[0] || fail('usage: adbax boot <avd> [--cold] [--wipe] [--no-window] [--gpu mode] ' +
    '[--memory MB] [--cores N]   (see `adbax avds`)');
  const already = await runningAs(avd);
  if (already) {
    await prepare(already);
    pinSerial(already);
    return ctx.out(`${avd} already runs as ${already} (pinned)`);
  }
  warnHostMemory();
  const before = new Set((await listDevices()).map((d) => d.serial));
  // The host's GPU keeps drawing off the CPU, which a starved guest needs most.
  const args = ['-avd', avd, '-no-boot-anim', '-no-audio', '-gpu', String(flags.gpu || 'host')];
  if (flags.memory) args.push('-memory', String(flags.memory));
  if (flags.cores) args.push('-cores', String(flags.cores));
  if (flags.cold) args.push('-no-snapshot-load');
  if (flags.wipe) args.push('-wipe-data');
  if (flags['no-window']) args.push('-no-window');
  const logFile = cachePath(`emulator-${avd}.log`);
  const log = fs.openSync(logFile, 'w');
  // The launcher execs into the emulator itself, so an exit here is the
  // emulator giving up: an unknown AVD name, or one that is already running.
  const child = spawn(emulatorBinary(), args, { detached: true, stdio: ['ignore', log, log] });
  let exitCode = null;
  child.on('exit', (code) => { exitCode = code; });
  child.unref();
  process.stderr.write('booting ' + avd);
  let serial = null;
  for (let i = 0; i < 180; i++) {
    await delay(2000);
    if (exitCode) fail(`\nthe emulator exited with status ${exitCode}. Log: ${logFile}`);
    process.stderr.write('.');
    if (!serial) serial = ((await listDevices()).find((d) => !before.has(d.serial)) || {}).serial || null;
    if (!serial) continue;
    const booted = (await adbRaw(['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], { soft: true })).trim();
    if (booted === '1') {
      await settle(serial);
      await prepare(serial);
      pinSerial(serial);
      process.stderr.write('\n');
      return ctx.out(`booted ${serial} (pinned)`);
    }
  }
  fail(`\ntimed out after 6 min. Log: ${logFile}`);
}

export async function kill(ctx) {
  if (ctx.flags.all) {
    for (const d of await listDevices()) {
      if (d.serial.startsWith('emulator-')) await adbRaw(['-s', d.serial, 'emu', 'kill'], { soft: true });
    }
  } else {
    await (await ctx.device()).adb.run(['emu', 'kill'], { soft: true });
  }
  ctx.out('sent kill');
}
