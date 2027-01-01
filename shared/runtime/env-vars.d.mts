export interface UnrecognizedPiWebappEnvVar {
  name: string;
  suggestion: string | null;
}

export declare const PUBLIC_PI_WEBAPP_ENV_VARS: readonly string[];
export declare const INTERNAL_PI_WEBAPP_ENV_VARS: readonly string[];
export declare const KNOWN_PI_WEBAPP_ENV_VARS: ReadonlySet<string>;

export declare function suggestPiWebappEnvVar(name: string): string | null;
export declare function findUnrecognizedPiWebappEnvVars(env?: NodeJS.ProcessEnv): UnrecognizedPiWebappEnvVar[];
export declare function formatUnrecognizedPiWebappEnvWarning(entries: readonly UnrecognizedPiWebappEnvVar[]): string | null;
