import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  boot,
  createRuntimeResolution,
  initProfile,
  loadProfileDirectory,
  PluginPackages,
  readProfilePatches,
} from '@deepseek-ai/dsh-app-boot';

const DSH_MODULES_DIR =
  process.env.DSH_MODULES_DIR ||
  '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules';
const DSH_INSTALL_ANCHOR = resolve(DSH_MODULES_DIR, '..', 'package.json');
const PKG_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function linkDir(target, linkPath) {
  mkdirSync(dirname(linkPath), { recursive: true });
  try {
    const stat = lstatSync(linkPath);
    if (stat.isSymbolicLink()) unlinkSync(linkPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  symlinkSync(target, linkPath, 'dir');
}

test('DSH app-boot loads standalone dsh-turn-rollback bundle over @deepseek-ai/dsh-base', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-turn-rollback-boot-'));
  const home = join(tempRoot, 'dsh-home');
  const workspaceDir = join(tempRoot, 'workspace');
  const profileDir = join(home, 'profiles', 'rollback-only');
  const prevHome = process.env.DSH_HOME;
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });
  process.env.DSH_HOME = home;

  try {
    initProfile(profileDir, ['@deepseek-ai/dsh-base']);
    linkDir(PKG_ROOT, join(profileDir, 'node_modules', 'dsh-turn-rollback'));
    const pkgJsonPath = join(profileDir, 'package.json');
    const manifest = existsSync(pkgJsonPath)
      ? JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
      : { name: 'dsh-profile-rollback', private: true, dependencies: {}, dsh: { profile: { bundles: [] } } };
    manifest.dependencies ||= {};
    manifest.dependencies['dsh-turn-rollback'] = `link:${PKG_ROOT}`;
    manifest.dsh ||= {};
    manifest.dsh.profile ||= {};
    manifest.dsh.profile.bundles = ['@deepseek-ai/dsh-base', 'dsh-turn-rollback'];
    writeFileSync(pkgJsonPath, JSON.stringify(manifest, null, 2) + '\n');

    const baseYml = join(profileDir, 'cordis.yml');
    writeFileSync(baseYml, '[]\n');
    // DSH 0.3.0's launcher context carries command-line overlay *files* that every
    // composition rereads (ProfileContext.overlayPaths) instead of parsed rows.
    const overlayPath = join(tempRoot, 'overlays.yml');
    writeFileSync(
      overlayPath,
      [
        '- id: session-telemetry-otel',
        '  disabled: true',
        '- id: hmr',
        '  disabled: true',
        '- id: sandbox-policy',
        '  config:',
        '    mode: workspace-write',
        `    workspaceRoot: '${workspaceDir}'`,
        '',
      ].join('\n'),
    );
    const profile = {
      name: 'rollback-only',
      dir: profileDir,
      patchPath: join(profileDir, 'cordis.patch.yml'),
      installAnchor: DSH_INSTALL_ANCHOR,
      cwd: workspaceDir,
      home,
      startedBundles: ['@deepseek-ai/dsh-base', 'dsh-turn-rollback'],
      telemetryDisabledEnv: '1',
      overlayPaths: [overlayPath],
    };

    const loaded = loadProfileDirectory('rollback-bundle-test', profileDir, DSH_INSTALL_ANCHOR);
    const resolution = await createRuntimeResolution({
      installAnchor: DSH_INSTALL_ANCHOR,
      profile: loaded,
      home,
    });

    const ctx = await boot(
      'rollback-bundle-test',
      baseYml,
      readProfilePatches('rollback-bundle-test', profile),
      async (ctx) => {
        ctx.provide('profileContext', profile);
        await ctx.plugin(PluginPackages, { resolution }).await();
      },
    );

    try {
      assert.ok(ctx.get('turnRollback'), 'turnRollback service should mount standalone');
      assert.ok(ctx.get('agentLoop'), 'built-in agentLoop should remain active');

      // Prove the overlay actually reached the composed tree: a misspelled row
      // id or a dropped config would otherwise leave this suite green while the
      // test silently stopped exercising the patch it was written for.
      const sandboxPolicy = ctx.get('sandboxPolicy');
      assert.ok(sandboxPolicy, 'sandbox-policy row should be composed from @deepseek-ai/dsh-base');
      assert.equal(sandboxPolicy.defaultMode, 'workspace-write');
      assert.equal(sandboxPolicy.workspaceRoot, workspaceDir);
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
