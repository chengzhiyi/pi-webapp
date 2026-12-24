export interface FingerprintResult {
  fingerprint: string;
  files: string[];
}

export function isNpmRuntimeExcludedDevDependency(name: string): boolean;
export function isDesktopShellPath(filename: string): boolean;
export function computeNpmRuntimeFingerprint(root?: string): Promise<FingerprintResult>;
export function computeDesktopShellFingerprint(root?: string): Promise<FingerprintResult>;
