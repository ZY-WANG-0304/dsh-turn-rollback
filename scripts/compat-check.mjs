#!/usr/bin/env node
/**
 * DSH compatibility sweep for `dsh-turn-rollback`.
 *
 * The plugin declares the DSH build line it was validated against
 * (`engines.dsh`, e.g. `>=0.3.0-rc.1 <0.4.0-0`) instead of mirroring DSH's
 * version numbers, so "is the newest DSH still fine?" is a question with a
 * mechanical answer: run the integration suite against that runtime and compare
 * the version with the declared range.
 *
 * Usage:
 *   node scripts/compat-check.mjs                     # newest published DSH (`next` tag)
 *   node scripts/compat-check.mjs --version 0.3.1     # a specific version or dist-tag
 *   node scripts/compat-check.mjs --runtime <dir>     # reuse an installed DSH `node_modules`
 *   node scripts/compat-check.mjs --json              # machine-readable summary
 *   node scripts/compat-check.mjs --strict-range      # exit 2 when outside engines.dsh
 *
 * `--runtime` takes a DSH installation's `node_modules` directory (the one that
 * contains `@deepseek-ai/dsh-app-boot`), which is what the tests' loader reads
 * through `DSH_MODULES_DIR`. Without it the CLI package is installed once into a
 * cache keyed by version, so repeat runs are cheap.
 *
 * Exit code: 0 when the suite passes, 1 when it fails or the runtime cannot be
 * prepared. A version outside the declared range is reported but does not fail
 * the run — that is the signal to validate and widen `engines.dsh`.
 */

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE_ROOT = join(tmpdir(), 'dsh-turn-rollback-compat');

/** @param {string[]} argv */
function parseArgs(argv) {
  const options = { version: 'next', runtime: '', json: false, strictRange: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--strict-range') options.strictRange = true;
    else if (arg === '--version') options.version = argv[++index] ?? 'next';
    else if (arg === '--runtime') options.runtime = argv[++index] ?? '';
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/compat-check.mjs [--version <dsh>] [--runtime <node_modules>] [--strict-range] [--json]',
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return options;
}

/** npm run through the active executable, keeping the user's registry config. */
function runNpm(args) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npm, args, { encoding: 'utf8', env: process.env });
  if (result.error) {
    throw new Error(`cannot run ${npm} ${args[0]}: ${result.error.message}`);
  }
  if (result.status === null) {
    throw new Error(`${npm} ${args[0]} did not exit normally (signal ${result.signal ?? 'unknown'})`);
  }
  return result;
}

/**
 * Pin a dist-tag or range to a concrete version before it becomes a cache key,
 * otherwise `--version next` answers with whatever `next` meant the first time
 * it ran — the opposite of a compatibility sweep.
 * @param {string} version npm version, range, or dist-tag
 */
function resolveVersion(version) {
  if (/^\d+\.\d+\.\d+/.test(version)) return version;
  const result = runNpm(['view', `@deepseek-ai/dsh@${version}`, 'version', '--json']);
  if (result.status !== 0) {
    throw new Error(`cannot resolve @deepseek-ai/dsh@${version}:\n${result.stderr || result.stdout}`);
  }
  const parsed = JSON.parse(result.stdout);
  const resolved = Array.isArray(parsed) ? parsed.at(-1) : String(parsed).trim();
  if (!resolved) throw new Error(`@deepseek-ai/dsh@${version} resolved to no version`);
  return resolved;
}

/**
 * Install one DSH version into the cache and return its `node_modules`.
 * @param {string} version concrete npm version (already pinned)
 */
function prepareRuntime(version) {
  const target = join(CACHE_ROOT, version.replace(/[^0-9A-Za-z._-]/g, '_'));
  const modulesDir = join(target, 'node_modules');
  const installed = join(modulesDir, '@deepseek-ai', 'dsh-app-boot');
  if (existsSync(installed)) return { modulesDir, cached: true };

  mkdirSync(target, { recursive: true });
  const result = runNpm([
    'install',
    '--prefix',
    target,
    '--no-audit',
    '--no-fund',
    '--loglevel',
    'error',
    `@deepseek-ai/dsh@${version}`,
  ]);
  if (result.status !== 0) {
    throw new Error(`npm install @deepseek-ai/dsh@${version} failed:\n${result.stderr || result.stdout}`);
  }
  if (!existsSync(installed)) {
    throw new Error(`installed @deepseek-ai/dsh@${version} but ${installed} is missing`);
  }
  return { modulesDir, cached: false };
}

/** Read the runtime's own version from the installed CLI package. */
function runtimeVersion(modulesDir) {
  const pkgPath = join(modulesDir, '@deepseek-ai', 'dsh', 'package.json');
  if (!existsSync(pkgPath)) return null;
  return JSON.parse(readFileSync(pkgPath, 'utf8')).version ?? null;
}

/**
 * Evaluate the declared `engines.dsh` range with the runtime's own semver, so
 * prerelease handling matches DSH exactly (`includePrerelease: true`).
 * @param {string} modulesDir
 * @param {string} version
 * @param {string} range
 */
function rangeVerdict(modulesDir, version, range) {
  if (!version || !range) return { checked: false, satisfied: null };
  for (const anchor of [join(modulesDir, 'semver', 'package.json'), import.meta.url]) {
    try {
      const semver = createRequire(anchor)('semver');
      return { checked: true, satisfied: semver.satisfies(version, range, { includePrerelease: true }) };
    } catch {
      // Try the next anchor; the runtime may nest semver under the CLI package.
    }
  }
  return { checked: false, satisfied: null };
}

/** Every `tests/*.test.mjs`, sorted, so a new suite is picked up automatically. */
function testFiles() {
  const dir = join(PKG_ROOT, 'tests');
  return readdirSync(dir)
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => join('tests', name));
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));
  const range = manifest.engines?.dsh ?? '';

  let modulesDir = options.runtime ? resolve(options.runtime) : '';
  let cached = false;
  let pinned = options.version;
  if (!modulesDir) {
    pinned = resolveVersion(options.version);
    const prepared = prepareRuntime(pinned);
    modulesDir = prepared.modulesDir;
    cached = prepared.cached;
  }
  const version = runtimeVersion(modulesDir);
  if (!version) throw new Error(`${modulesDir} does not look like a DSH runtime (no @deepseek-ai/dsh)`);

  const files = testFiles();
  const started = Date.now();
  const result = spawnSync(
    process.execPath,
    ['--test', '--import', './tests/register-dsh-loader.mjs', ...files],
    {
      cwd: PKG_ROOT,
      encoding: 'utf8',
      env: { ...process.env, DSH_MODULES_DIR: modulesDir },
    },
  );
  if (result.error) {
    throw new Error(`cannot run the test suite: ${result.error.message}`);
  }
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const passed = Number(/^# pass (\d+)$/m.exec(output)?.[1] ?? output.match(/pass (\d+)/)?.[1] ?? 0);
  const failed = Number(/^# fail (\d+)$/m.exec(output)?.[1] ?? output.match(/fail (\d+)/)?.[1] ?? 0);
  const ok = result.status === 0;
  const verdict = rangeVerdict(modulesDir, version, range);

  const summary = {
    plugin: `${manifest.name}@${manifest.version}`,
    requested: options.runtime ? null : options.version,
    pinned: pinned === options.version ? null : pinned,
    dsh: version,
    runtime: modulesDir,
    runtimeCached: cached,
    enginesDsh: range,
    inRange: verdict.satisfied,
    suite: { ok, passed, failed, files: files.length, seconds: Math.round((Date.now() - started) / 1000) },
  };

  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`plugin      ${summary.plugin}`);
    console.log(`dsh         ${version}${cached ? ' (cached runtime)' : ''}`);
    console.log(`engines.dsh ${range || '(none)'}`);
    console.log(
      `range       ${verdict.checked ? (verdict.satisfied ? 'INSIDE the declared range' : 'OUTSIDE the declared range') : 'unverified (no semver in runtime)'}`,
    );
    console.log(`suite       ${ok ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed (${summary.suite.seconds}s, ${files.length} files)`);
    if (!ok) {
      console.log('\n--- failing output (tail) ---');
      console.log(output.split('\n').slice(-60).join('\n'));
    }
    if (verdict.satisfied === false) {
      console.log(
        `\nThis DSH build is outside engines.dsh. If the suite passed, publish a plugin patch that widens the range to cover ${version.split('.').slice(0, 2).join('.')}.x; if it failed, fix the plugin first.`,
      );
    }
    if (!ok) {
      console.log('\nDo not widen engines.dsh for this build until the suite passes.');
    }
  }

  if (!ok) process.exit(1);
  // 0 = verified inside the declared range, 2 = the suite passed but this build
  // is outside (or not checkable against) engines.dsh, which is a decision for a
  // human, not a test failure.
  const rangeUnknown = verdict.checked === false;
  process.exit(rangeUnknown || verdict.satisfied === false ? (options.strictRange ? 2 : 0) : 0);
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ok: false, error: { message } }, null, 2));
  } else {
    console.error(`compat-check failed: ${message}`);
  }
  process.exit(1);
}
