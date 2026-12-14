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
  const options = { version: 'next', runtime: '', json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--version') options.version = argv[++index] ?? 'next';
    else if (arg === '--runtime') options.runtime = argv[++index] ?? '';
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/compat-check.mjs [--version <dsh>] [--runtime <node_modules>] [--json]');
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
  return spawnSync(npm, args, { encoding: 'utf8', env: process.env });
}

/**
 * Install one DSH version into the cache and return its `node_modules`.
 * @param {string} version npm version or dist-tag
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
  try {
    const semver = createRequire(join(modulesDir, 'semver', 'package.json'))('semver');
    return { checked: true, satisfied: semver.satisfies(version, range, { includePrerelease: true }) };
  } catch {
    return { checked: false, satisfied: null };
  }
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
  if (!modulesDir) {
    const prepared = prepareRuntime(options.version);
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
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const passed = Number(/^# pass (\d+)$/m.exec(output)?.[1] ?? output.match(/pass (\d+)/)?.[1] ?? 0);
  const failed = Number(/^# fail (\d+)$/m.exec(output)?.[1] ?? output.match(/fail (\d+)/)?.[1] ?? 0);
  const ok = result.status === 0;
  const verdict = rangeVerdict(modulesDir, version, range);

  const summary = {
    plugin: `${manifest.name}@${manifest.version}`,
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

  process.exit(ok ? 0 : 1);
}

try {
  main();
} catch (error) {
  console.error(`compat-check failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
