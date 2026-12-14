import type { Level, Project, ShareAccessMode, ShareVersionSummary, UserLibraryState } from './types';

export interface SharedProjectRecord {
  locked?: false;
  shareId: string;
  project: Project;
  libraryState?: UserLibraryState;
  accessMode: ShareAccessMode;
  requiresPin: boolean;
  createdAt: string;
  updatedAt: string;
  version: number;
  latestVersion: number;
  versions: ShareVersionSummary[];
  savedBy?: string;
  note?: string;
}

export interface LockedShareInfo {
  locked: true;
  shareId: string;
  addressHint?: string;
  accessMode: ShareAccessMode;
  requiresPin: true;
  latestVersion: number;
  versions: ShareVersionSummary[];
}

export type SharedProjectLoadResult = SharedProjectRecord | LockedShareInfo;

export function isLockedShare(res: SharedProjectLoadResult): res is LockedShareInfo {
  return Boolean((res as LockedShareInfo).locked);
}

export interface PublishShareOptions {
  shareId?: string;
  accessMode: ShareAccessMode;
  pin?: string;
  /** Pass true to keep an existing PIN unchanged when updating settings without re-typing it */
  keepExistingPin?: boolean;
  libraryState?: UserLibraryState;
  expectedUpdatedAt?: string;
  saveAsNewVersion?: boolean;
  savedBy?: string;
  note?: string;
}

export interface SaveSharedEditOptions {
  shareId: string;
  pin?: string;
  pinHash?: string;
  libraryState?: UserLibraryState;
  expectedUpdatedAt?: string;
  saveAsNewVersion?: boolean;
  savedBy?: string;
  note?: string;
}

export class ShareApiError extends Error {
  status: number;
  code: string;
  serverRecord?: SharedProjectRecord;

  constructor(message: string, status: number, code: string, serverRecord?: SharedProjectRecord) {
    super(message);
    this.name = 'ShareApiError';
    this.status = status;
    this.code = code;
    this.serverRecord = serverRecord;
  }
}

const SHARE_ID_RE = /^[a-zA-Z0-9_-]{6,48}$/;
const OWNER_KEY_PREFIX = 'renovation.shareOwner.';
const SESSION_PIN_PREFIX = 'renovation.sharePinHash.';
const AUTHOR_NAME_KEY = 'renovation.collaboratorName';

export function isValidShareId(id: string): boolean {
  return SHARE_ID_RE.test(id);
}

export function generateShareId(address?: string): string {
  const slug = (address || 'project')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const rand = randomToken(8);
  const base = slug ? `${slug}-${rand}` : `share-${rand}`;
  return base.slice(0, 48);
}

export function randomToken(length = 16): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(length);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export function extractShareParamsFromSearch(search: string): { shareId: string | null; version?: number } {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const raw = params.get('share')?.trim() ?? '';
  const shareId = isValidShareId(raw) ? raw : null;
  const rawV = params.get('v')?.trim() ?? '';
  const parsedV = rawV ? Number.parseInt(rawV, 10) : NaN;
  const version = Number.isFinite(parsedV) && parsedV >= 1 ? parsedV : undefined;
  return { shareId, version };
}

export function extractShareIdFromSearch(search: string): string | null {
  return extractShareParamsFromSearch(search).shareId;
}

export function buildShareUrl(shareId: string, origin?: string, pathname = '/', version?: number): string {
  const baseOrigin = origin ?? (typeof window !== 'undefined' ? window.location.origin : '');
  const cleanPath = pathname || '/';
  const vSuffix = version && version >= 1 ? `&v=${version}` : '';
  return `${baseOrigin}${cleanPath}?share=${encodeURIComponent(shareId)}${vSuffix}`;
}

export async function hashPin(pin?: string): Promise<string | undefined> {
  const clean = pin?.trim();
  if (!clean) return undefined;
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const encoded = new TextEncoder().encode(`renovation-share-pin:${clean}`);
    const digest = await subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  let h = 2166136261;
  for (let i = 0; i < clean.length; i++) {
    h ^= clean.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `fnv1a-${(h >>> 0).toString(16).padStart(8, '0')}`;
}

export function getShareOwnerToken(shareId: string): string | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined;
    return localStorage.getItem(`${OWNER_KEY_PREFIX}${shareId}`) || undefined;
  } catch {
    return undefined;
  }
}

export function saveShareOwnerToken(shareId: string, token: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(`${OWNER_KEY_PREFIX}${shareId}`, token);
  } catch {
    // Ignore storage quota / private-mode restrictions
  }
}

export function getSessionPinHash(shareId: string): string | undefined {
  try {
    if (typeof sessionStorage === 'undefined') return undefined;
    return sessionStorage.getItem(`${SESSION_PIN_PREFIX}${shareId}`) || undefined;
  } catch {
    return undefined;
  }
}

export function saveSessionPinHash(shareId: string, pinHash: string): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    sessionStorage.setItem(`${SESSION_PIN_PREFIX}${shareId}`, pinHash);
  } catch {
    // Ignore private-mode restrictions
  }
}

export function clearSessionPinHash(shareId: string): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    sessionStorage.removeItem(`${SESSION_PIN_PREFIX}${shareId}`);
  } catch {
    // Ignore private-mode restrictions
  }
}

export function getSavedAuthorName(fallback?: string): string {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(AUTHOR_NAME_KEY)?.trim();
      if (saved) return saved;
    }
  } catch {
    // Ignore storage read errors
  }
  return fallback?.trim() || '';
}

export function saveAuthorName(name: string): void {
  const clean = name.trim();
  if (!clean) return;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(AUTHOR_NAME_KEY, clean);
    }
  } catch {
    // Ignore storage write errors
  }
}

export function mergeSharedLibraryState(localLib: UserLibraryState, sharedLib?: UserLibraryState): UserLibraryState {
  if (!sharedLib) return localLib;
  const seenIds = new Set(localLib.custom.map((c) => c.id));
  const mergedCustom = [...localLib.custom];
  for (const item of sharedLib.custom ?? []) {
    if (!seenIds.has(item.id)) {
      mergedCustom.push(item);
      seenIds.add(item.id);
    }
  }
  return {
    overrides: { ...sharedLib.overrides, ...localLib.overrides },
    custom: mergedCustom,
    deleted: localLib.deleted ?? [],
    quickRateOverrides: { ...(sharedLib.quickRateOverrides ?? {}), ...(localLib.quickRateOverrides ?? {}) },
  };
}

export type ProjectCloudSyncStatus = 'in_sync' | 'cloud_newer_clean' | 'diverged';

/**
 * Compares a local project copy against the latest cloud share record so User 1's
 * Projects tab can auto-pull User 2's newer saves cleanly or flag local-vs-cloud divergence.
 */
export function evaluateProjectSyncStatus(localProject: Project, cloudRecord: SharedProjectRecord): ProjectCloudSyncStatus {
  const localVersion = localProject.shareVersion ?? 0;
  const localSyncedAt = localProject.shareUpdatedAt;
  const cloudVersion = cloudRecord.latestVersion ?? cloudRecord.version;
  const cloudUpdatedAt = cloudRecord.updatedAt;

  const cloudHasNewer = cloudVersion > localVersion || Boolean(cloudUpdatedAt && cloudUpdatedAt !== localSyncedAt);
  if (!cloudHasNewer) return 'in_sync';

  const hasLocalEditsSinceSync = Boolean(localSyncedAt && localProject.updatedAt > localSyncedAt);
  return hasLocalEditsSinceSync ? 'diverged' : 'cloud_newer_clean';
}

/**
 * Replaces any inline base64 `data:` floor plan URLs inside `project.planFiles`
 * with durable cloud URLs via `uploadAsset`, leaving already-hosted `https://`
 * plan URLs untouched so saving new versions never re-uploads existing floor plans.
 */
export async function preparePlanFilesForShare(
  project: Project,
  uploadAsset: (asset: { level: Level; name: string; dataUrl: string }) => Promise<string>,
): Promise<Project> {
  if (!project.planFiles?.length) return project;
  const nextPlanFiles = await Promise.all(
    project.planFiles.map(async (pf) => {
      if (!pf.url || !pf.url.startsWith('data:')) return pf;
      const cloudUrl = await uploadAsset({ level: pf.level, name: pf.name, dataUrl: pf.url });
      return { ...pf, url: cloudUrl };
    }),
  );
  return { ...project, planFiles: nextPlanFiles };
}

async function parseErrorResponse(res: Response): Promise<ShareApiError> {
  let payload: { error?: string; code?: string; serverRecord?: SharedProjectRecord } = {};
  try {
    payload = (await res.json()) as typeof payload;
  } catch {
    // Response may not be JSON (e.g. local Vite dev without API routes, or 413 from edge)
  }
  if (res.status === 413) {
    return new ShareApiError(
      'Uploaded floor plan file exceeds the 4 MB single-file transfer limit. Try compressing the image or PDF before sharing.',
      413,
      'PAYLOAD_TOO_LARGE',
    );
  }
  const message = payload.error || `Share API request failed (${res.status})`;
  const code = payload.code || `HTTP_${res.status}`;
  return new ShareApiError(message, res.status, code, payload.serverRecord);
}

export async function loadSharedProject(
  shareId: string,
  opts?: { version?: number; pinHash?: string },
): Promise<SharedProjectLoadResult> {
  const query = new URLSearchParams({ id: shareId });
  if (opts?.version) query.set('v', String(opts.version));

  const headers: Record<string, string> = { Accept: 'application/json' };
  const ownerToken = getShareOwnerToken(shareId);
  if (ownerToken) headers['x-share-owner'] = ownerToken;
  const pinHash = opts?.pinHash || getSessionPinHash(shareId);
  if (pinHash) headers['x-share-pin-hash'] = pinHash;

  const res = await fetch(`/api/share?${query.toString()}`, { method: 'GET', headers });
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as SharedProjectLoadResult;
}

export async function unlockSharedProject(
  shareId: string,
  pin: string,
  opts?: { version?: number },
): Promise<SharedProjectRecord> {
  const pinHash = await hashPin(pin);
  if (!pinHash) {
    throw new ShareApiError('Please enter the access PIN.', 400, 'PIN_REQUIRED');
  }
  const res = await fetch('/api/share?kind=unlock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      kind: 'unlock',
      shareId,
      version: opts?.version,
      pinHash,
      ownerToken: getShareOwnerToken(shareId),
    }),
  });
  if (!res.ok) throw await parseErrorResponse(res);
  saveSessionPinHash(shareId, pinHash);
  return (await res.json()) as SharedProjectRecord;
}

export async function uploadSharedPlanAsset(
  shareId: string,
  asset: { level: Level; name: string; dataUrl: string },
): Promise<string> {
  const res = await fetch('/api/share?kind=asset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      kind: 'asset',
      shareId,
      level: asset.level,
      name: asset.name,
      dataUrl: asset.dataUrl,
    }),
  });
  if (!res.ok) throw await parseErrorResponse(res);
  const data = (await res.json()) as { url?: string };
  if (!data.url) throw new ShareApiError('Upload succeeded without a blob URL', 500, 'INVALID_RESPONSE');
  return data.url;
}

export async function publishSharedProject(project: Project, opts: PublishShareOptions): Promise<SharedProjectRecord> {
  const shareId =
    opts.shareId && isValidShareId(opts.shareId)
      ? opts.shareId
      : project.shareId && isValidShareId(project.shareId)
        ? project.shareId
        : generateShareId(project.address);

  let ownerToken = getShareOwnerToken(shareId);
  if (!ownerToken) {
    ownerToken = randomToken(24);
    saveShareOwnerToken(shareId, ownerToken);
  }
  if (opts.savedBy?.trim()) saveAuthorName(opts.savedBy);

  const prepared = await preparePlanFilesForShare(project, (asset) => uploadSharedPlanAsset(shareId, asset));
  const pinHash = await hashPin(opts.pin);
  const projectPayload: Project = { ...prepared, shareId, shareAccess: opts.accessMode };

  const res = await fetch('/api/share?kind=project', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      kind: 'project',
      action: 'publish',
      shareId,
      project: projectPayload,
      libraryState: opts.libraryState,
      accessMode: opts.accessMode,
      pinHash,
      keepExistingPin: opts.keepExistingPin ?? false,
      ownerToken,
      expectedUpdatedAt: opts.expectedUpdatedAt,
      saveAsNewVersion: opts.saveAsNewVersion ?? false,
      savedBy: opts.savedBy?.trim() || 'Project Owner',
      note: opts.note?.trim() || undefined,
    }),
  });
  if (!res.ok) throw await parseErrorResponse(res);
  const rec = (await res.json()) as SharedProjectRecord;
  if (pinHash) saveSessionPinHash(shareId, pinHash);
  else if (!opts.keepExistingPin) clearSessionPinHash(shareId);
  return rec;
}

export async function saveSharedProjectEdit(project: Project, opts: SaveSharedEditOptions): Promise<SharedProjectRecord> {
  const prepared = await preparePlanFilesForShare(project, (asset) => uploadSharedPlanAsset(opts.shareId, asset));
  const authPinHash = opts.pinHash || (await hashPin(opts.pin)) || getSessionPinHash(opts.shareId);
  const ownerToken = getShareOwnerToken(opts.shareId);
  if (opts.savedBy?.trim()) saveAuthorName(opts.savedBy);

  const res = await fetch('/api/share?kind=project', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      kind: 'project',
      action: 'save',
      shareId: opts.shareId,
      project: { ...prepared, shareId: opts.shareId },
      libraryState: opts.libraryState,
      authPinHash,
      ownerToken,
      expectedUpdatedAt: opts.expectedUpdatedAt,
      saveAsNewVersion: opts.saveAsNewVersion ?? false,
      savedBy: opts.savedBy?.trim() || 'Collaborator',
      note: opts.note?.trim() || undefined,
    }),
  });
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as SharedProjectRecord;
}
