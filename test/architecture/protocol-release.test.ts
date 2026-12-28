import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type HostedViewContribution,
  type HostedVoiceRealtimeResult,
  isHostedViewContribution,
  isHostedVoiceRealtimeInput,
  isHostedVoiceTranscribeInput,
} from '@chengzhiyi/pi-web-protocol';
import {
  isHostedVoiceRealtimeInput as isHostVoiceRealtimeInput,
  isHostedVoiceTranscribeInput as isHostVoiceTranscribeInput,
} from '#contracts/voice-companion.ts';

// The release helper is plain JavaScript so it can run before npm ci.
// @ts-expect-error No declaration file is needed for this CI-only module.
import { syncProtocolDependency } from '../../scripts/release/sync-protocol-dependency.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

test('CI replaces the local protocol link with the exact published version before installation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-protocol-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ devDependencies: { '@chengzhiyi/pi-web-protocol': 'file:../pi-extensions/packages/protocol' } }));
  let args: string[] = [];
  const version = await syncProtocolDependency({ root, request: async () => Response.json({ version: '0.1.3' }),
    run: (_command: string, values: string[]) => { args = values; } });
  assert.equal(version, '0.1.3');
  assert(args.includes('--save-exact'));
  assert(args.includes('--package-lock-only'));
  assert(args.includes('@chengzhiyi/pi-web-protocol@0.1.3'));
});

test('published exact protocol pins are verified without following a newer latest or mutating the lock', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-protocol-pin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ devDependencies: { '@chengzhiyi/pi-web-protocol': '0.1.1' } }));
  const run = () => assert.fail('an exact published pin must not change');
  assert.equal(await syncProtocolDependency({ root, request: async (url: string) => {
    assert(url.endsWith('/0.1.1')); return Response.json({ version: '0.1.1' });
  }, run }), '0.1.1');
  await assert.rejects(syncProtocolDependency({ root, request: async () => Response.json({ version: '0.1.2' }), run }), /expected pinned/);
});

test('missing, unavailable, or prerelease protocol metadata stops CI before any mutation', async () => {
  for (const response of [new Response('', { status: 404 }), new Response('', { status: 503 }), Response.json({ version: '0.2.0-beta.1' })]) {
    await assert.rejects(syncProtocolDependency({ root: '/does-not-exist', request: async () => response,
      run: () => assert.fail('unexpected npm install') }), /protocol|stable/i);
  }
});

test('locked v2 development snapshots survive verification but never authorize release or network downgrade', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-protocol-snapshot-')); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'vendor'));
  const specifier = 'file:vendor/protocol-0.2.0-dev.0.tgz', bytes = Buffer.from('immutable-package-fixture');
  await writeFile(join(root, 'vendor/protocol-0.2.0-dev.0.tgz'), bytes);
  await writeFile(join(root, 'package.json'), JSON.stringify({ devDependencies: { '@chengzhiyi/pi-web-protocol': specifier } }));
  await writeFile(join(root, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/@chengzhiyi/pi-web-protocol': {
    version: '0.2.0-dev.0', resolved: specifier, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  } } }));
  const request = () => assert.fail('snapshot verification must not resolve registry latest');
  const run = () => assert.fail('snapshot verification must not mutate the pinned dependency');
  assert.equal(await syncProtocolDependency({ root, source: '.ci/protocol', request, run }), specifier);
  await assert.rejects(syncProtocolDependency({ root, request, run }), /verification-only/);
  await writeFile(join(root, 'vendor/protocol-0.2.0-dev.0.tgz'), 'tampered');
  await assert.rejects(syncProtocolDependency({ root, source: '.ci/protocol', request, run }), /integrity/);
});

test('unpublished protocol can use a built pinned checkout for verification only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-protocol-bootstrap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, '.ci/pi-extensions/packages/protocol');
  await mkdir(join(source, 'dist'), { recursive: true });
  await writeFile(join(source, 'package.json'), JSON.stringify({ name: '@chengzhiyi/pi-web-protocol', version: '0.1.0', main: './dist/index.js', types: './dist/index.d.ts' }));
  await writeFile(join(source, 'dist/index.js'), 'export {};');
  await writeFile(join(source, 'dist/index.d.ts'), 'export {};');
  await writeFile(join(root, 'package.json'), JSON.stringify({ devDependencies: {} }));
  let args: string[] = [];
  const result = await syncProtocolDependency({ root, source, request: async () => new Response('', { status: 404 }),
    run: (_command: string, values: string[]) => { args = values; } });
  assert.equal(result, 'file:.ci/pi-extensions/packages/protocol');
  assert(args.includes('@chengzhiyi/pi-web-protocol@file:.ci/pi-extensions/packages/protocol'));
  assert.equal(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).devDependencies['@chengzhiyi/pi-web-protocol'], undefined);
  await assert.rejects(syncProtocolDependency({ root, source, request: async () => new Response('', { status: 503 }) }), /503/);
  await rm(join(source, 'dist/index.d.ts'));
  await assert.rejects(syncProtocolDependency({ root, source, request: async () => new Response('', { status: 404 }) }), /ENOENT/);
});

test('installed @chengzhiyi/pi-web-protocol matches pinned manifest/lockfile and host 0.3.8 contract surface', async () => {
  const pkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(join(repoRoot, 'package-lock.json'), 'utf8'));
  const installed = JSON.parse(
    await readFile(join(repoRoot, 'node_modules/@chengzhiyi/pi-web-protocol/package.json'), 'utf8'),
  );
  const pinned = pkg.devDependencies?.['@chengzhiyi/pi-web-protocol'];
  assert.match(pinned, /^\d+\.\d+\.\d+$/, 'protocol dependency must be pinned to an exact published version');
  assert.equal(lock.packages?.['']?.devDependencies?.['@chengzhiyi/pi-web-protocol'], pinned);
  assert.equal(lock.packages?.['node_modules/@chengzhiyi/pi-web-protocol']?.version, pinned);
  assert.equal(installed.version, pinned);

  // Verify 0.3.8 voice broker contract parity with host contracts (google-vertex + authQueryParam)
  const vertexRealtime = { provider: 'google-vertex' as const };
  assert.equal(isHostVoiceRealtimeInput(vertexRealtime), true);
  assert.equal(
    isHostedVoiceRealtimeInput(vertexRealtime),
    true,
    'installed @chengzhiyi/pi-web-protocol must accept google-vertex realtime voice input (0.3.8+)',
  );

  const vertexTranscribe = { audioBase64: 'AA==', mimeType: 'audio/wav', provider: 'google-vertex' as const };
  assert.equal(isHostVoiceTranscribeInput(vertexTranscribe), true);
  assert.equal(
    isHostedVoiceTranscribeInput(vertexTranscribe),
    true,
    'installed @chengzhiyi/pi-web-protocol must accept google-vertex transcribe voice input (0.3.8+)',
  );

  const authQueryParam: HostedVoiceRealtimeResult['authQueryParam'] = 'ticket';
  assert.equal(authQueryParam, 'ticket');

  // Verify 0.3.8 HostedViewContribution entry.hidden typing and runtime validation
  const baseContribution: HostedViewContribution = {
    entry: {
      label: 'Ambient Overlay',
      description: { zh: 'Ambient overlay', en: 'Ambient overlay' },
      kind: 'overlay',
      hidden: true,
    },
    panels: ['overlay'],
    artifactTools: [],
    toolViews: [],
    panelAlias: { prefix: 'overlay:', kind: 'overlay', title: 'Ambient Overlay' },
  };
  assert.equal(isHostedViewContribution(baseContribution), true);
  assert.equal(
    isHostedViewContribution({
      ...baseContribution,
      entry: { ...baseContribution.entry, hidden: 'yes' },
    }),
    false,
    'installed @chengzhiyi/pi-web-protocol must reject non-boolean entry.hidden (0.3.8+)',
  );
});
