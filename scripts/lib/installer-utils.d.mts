export const EXTENSION_ID_REGEX: RegExp;
export const CHROME_EXTENSION_ORIGIN_REGEX: RegExp;
export const MANIFEST_NAME: string;
export const MANIFEST_DESCRIPTION: string;
export const VIDDOCK_NAME_PREFIX: string;

export interface BrowserProfileRootsOptions {
  platform?: NodeJS.Platform | string;
  homeDir?: string;
  localAppData?: string;
}

export interface DetectExtensionIdOptions extends BrowserProfileRootsOptions {
  browserDirs?: string[];
}

export interface MergeAllowedOriginsOptions {
  replaceOrigins?: boolean;
}

export interface NativeHostManifest {
  name: string;
  description: string;
  path: string;
  type: 'stdio';
  allowed_origins: string[];
}

export interface BuildNativeHostManifestOptions {
  launcherPath: string;
  extensionId: string;
  existingManifest?: Partial<NativeHostManifest> | null;
  replaceOrigins?: boolean;
}

export interface WriteNativeHostManifestOptions {
  launcherPath: string;
  extensionId: string;
  replaceOrigins?: boolean;
  mode?: number;
  dryRun?: boolean;
}

export function getBrowserProfileRoots(options?: BrowserProfileRootsOptions): string[];
export function extractVidDockExtensionId(preferencesInput: unknown): string | null;
export function detectExtensionId(options?: DetectExtensionIdOptions): string | null;
export function mergeAllowedOrigins(
  existingOrigins: unknown,
  targetExtensionId: string,
  options?: MergeAllowedOriginsOptions,
): string[];
export function readExistingManifest(manifestPath: string): Record<string, unknown> | null;
export function buildNativeHostManifest(options: BuildNativeHostManifestOptions): NativeHostManifest;
export function writeNativeHostManifest(
  manifestPath: string,
  options: WriteNativeHostManifestOptions,
): NativeHostManifest;
