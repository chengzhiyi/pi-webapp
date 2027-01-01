import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type DesktopTargetId = 'mac-arm64' | 'mac-x64' | 'win-x64' | 'linux-x64';

export interface ReleaseAsset {
  name: string;
  bytes: number;
  sha256: string;
}

export interface ReleaseTarget {
  target: DesktopTargetId | string;
  platform: string;
  arch: string;
  asset: ReleaseAsset;
}

export interface DesktopReleaseManifest {
  schemaVersion: number;
  version: string;
  build: number;
  tag: string;
  unsigned?: boolean;
  notarized?: boolean;
  prerelease?: boolean;
  targets: ReleaseTarget[];
}

declare const data: DesktopReleaseManifest;
export { data };

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const targetSpecs: Array<{
  target: DesktopTargetId;
  platform: string;
  arch: string;
  os: string;
  artifactArch: string;
  ext: string;
}> = [
  { target: 'mac-arm64', platform: 'darwin', arch: 'arm64', os: 'mac', artifactArch: 'arm64', ext: 'dmg' },
  { target: 'mac-x64', platform: 'darwin', arch: 'x64', os: 'mac', artifactArch: 'x64', ext: 'dmg' },
  { target: 'win-x64', platform: 'win32', arch: 'x64', os: 'win', artifactArch: 'x64', ext: 'exe' },
  { target: 'linux-x64', platform: 'linux', arch: 'x64', os: 'linux', artifactArch: 'x86_64', ext: 'AppImage' },
];

export default {
  watch: ['../../../package.json', '../../../desktop/release.json'],
  load(): DesktopReleaseManifest {
    const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8')) as { version: string };
    const release = JSON.parse(readFileSync(resolve(rootDir, 'desktop/release.json'), 'utf8')) as {
      productName: string;
      buildNumber: number;
    };
    const version = pkg.version;
    const build = release.buildNumber;
    const tag = `desktop-v${version}-b${build}`;

    return {
      schemaVersion: 2,
      version,
      build,
      tag,
      unsigned: true,
      notarized: false,
      prerelease: true,
      targets: targetSpecs.map((spec) => ({
        target: spec.target,
        platform: spec.platform,
        arch: spec.arch,
        asset: {
          name: `${release.productName}-${version}-desktop.${build}-${spec.os}-${spec.artifactArch}.${spec.ext}`,
          bytes: 0,
          sha256: '',
        },
      })),
    };
  },
};
