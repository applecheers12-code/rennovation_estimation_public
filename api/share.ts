import type { VercelRequest, VercelResponse } from '@vercel/node';
import { BlobNotFoundError, get, put } from '@vercel/blob';
import type { LockedShareInfo, SharedProjectRecord } from '../project agent/shareClient';
import type { Project, ShareAccessMode, ShareVersionSummary, UserLibraryState } from '../project agent/types';

interface StoredShareRecord extends SharedProjectRecord {
  pinHash?: string;
  ownerToken?: string;
}

interface StoredVersionSnapshot {
  version: number;
  savedBy: string;
  note?: string;
  savedAt: string;
  project: Project;
  libraryState?: UserLibraryState;
}

interface ShareAssetBody {
  kind: 'asset';
  shareId?: string;
  level?: string;
  name?: string;
  dataUrl?: string;
}

interface ShareUnlockBody {
  kind: 'unlock';
  shareId?: string;
  version?: number;
  pinHash?: string;
  ownerToken?: string;
}

interface ShareProjectBody {
  kind: 'project';
  action?: 'publish' | 'save';
  shareId?: string;
  project?: Project;
  libraryState?: UserLibraryState;
  accessMode?: ShareAccessMode;
  pinHash?: string;
  keepExistingPin?: boolean;
  authPinHash?: string;
  ownerToken?: string;
  expectedUpdatedAt?: string;
  saveAsNewVersion?: boolean;
  savedBy?: string;
  note?: string;
}

const SHARE_ID_RE = /^[a-zA-Z0-9_-]{6,48}$/;
const DATA_URL_RE = /^data:([a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+);base64,([A-Za-z0-9+/=\s]+)$/;

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
};

function shareBlobPath(shareId: string): string {
  return `shares/${shareId}.json`;
}

function versionBlobPath(shareId: string, version: number): string {
  return `shares/${shareId}/versions/v${version}.json`;
}

function normalizeVersions(rec: StoredShareRecord): { latestVersion: number; versions: ShareVersionSummary[] } {
  const latestVersion = rec.latestVersion ?? Math.max(1, rec.version || 1);
  if (Array.isArray(rec.versions) && rec.versions.length > 0) {
    return { latestVersion, versions: rec.versions };
  }
  return {
    latestVersion,
    versions: [
      {
        version: latestVersion,
        savedBy: rec.savedBy || 'Project Owner',
        note: rec.note,
        savedAt: rec.updatedAt || rec.createdAt || new Date().toISOString(),
      },
    ],
  };
}

function sanitizeShareRecord(rec: StoredShareRecord, versionOverride?: StoredVersionSnapshot): SharedProjectRecord {
  const { latestVersion, versions } = normalizeVersions(rec);
  const project = versionOverride?.project ?? rec.project;
  const activeVersion = versionOverride?.version ?? latestVersion;
  const activeSavedAt = versionOverride?.savedAt ?? rec.updatedAt;
  return {
    locked: false,
    shareId: rec.shareId,
    project: {
      ...project,
      shareId: rec.shareId,
      shareAccess: rec.accessMode,
      shareVersion: activeVersion,
      shareUpdatedAt: rec.updatedAt,
    },
    libraryState: versionOverride?.libraryState ?? rec.libraryState,
    accessMode: rec.accessMode,
    requiresPin: Boolean(rec.pinHash),
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    version: activeVersion,
    latestVersion,
    versions,
    savedBy: versionOverride?.savedBy ?? rec.savedBy ?? versions[versions.length - 1]?.savedBy,
    note: versionOverride ? versionOverride.note : rec.note,
  };
}

function toLockedInfo(rec: StoredShareRecord): LockedShareInfo {
  const { latestVersion, versions } = normalizeVersions(rec);
  return {
    locked: true,
    shareId: rec.shareId,
    accessMode: rec.accessMode,
    requiresPin: true,
    latestVersion,
    versions: versions.map((v) => ({
      version: v.version,
      savedBy: v.savedBy,
      savedAt: v.savedAt,
    })),
  };
}

function parseBody<T>(req: VercelRequest): T {
  if (typeof req.body === 'string') {
    return JSON.parse(req.body) as T;
  }
  return (req.body ?? {}) as T;
}

async function readBlobJson<T>(pathname: string): Promise<T | null> {
  try {
    const result = await get(pathname, { access: 'public', useCache: false });
    if (!result || result.statusCode !== 200 || !result.stream) return null;
    return (await new Response(result.stream).json()) as T;
  } catch (err) {
    if (err instanceof BlobNotFoundError) return null;
    const msg = err instanceof Error ? err.message : String(err);
    if (/not found/i.test(msg)) return null;
    throw err;
  }
}

async function readStoredShare(shareId: string): Promise<StoredShareRecord | null> {
  return readBlobJson<StoredShareRecord>(shareBlobPath(shareId));
}

function isReadAuthorized(rec: StoredShareRecord, ownerToken?: string, pinHash?: string): boolean {
  if (!rec.pinHash) return true;
  if (rec.ownerToken && ownerToken && rec.ownerToken === ownerToken) return true;
  return Boolean(pinHash && pinHash === rec.pinHash);
}

function getHeader(req: VercelRequest, name: string): string | undefined {
  const val = req.headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0]?.trim() || undefined;
  return typeof val === 'string' ? val.trim() || undefined : undefined;
}

function isBlobConfigError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /BLOB_READ_WRITE_TOKEN|No token found|AccessDenied|store does not exist/i.test(msg);
}

async function resolveUnlockedRecord(
  existing: StoredShareRecord,
  requestedVersion: number | undefined,
  res: VercelResponse,
) {
  const { latestVersion } = normalizeVersions(existing);
  if (requestedVersion && requestedVersion !== latestVersion) {
    const snap = await readBlobJson<StoredVersionSnapshot>(versionBlobPath(existing.shareId, requestedVersion));
    if (!snap) {
      return res.status(404).json({
        error: `Version V${requestedVersion} was not found for this shared project.`,
        code: 'VERSION_NOT_FOUND',
      });
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json(sanitizeShareRecord(existing, snap));
  }
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json(sanitizeShareRecord(existing));
}

async function handleGetShare(req: VercelRequest, res: VercelResponse) {
  const rawId = Array.isArray(req.query.id) ? req.query.id[0] : req.query.id;
  const shareId = (rawId ?? '').trim();
  if (!SHARE_ID_RE.test(shareId)) {
    return res.status(400).json({ error: 'Invalid share ID.', code: 'INVALID_SHARE_ID' });
  }

  const rawV = Array.isArray(req.query.v) ? req.query.v[0] : req.query.v;
  const parsedV = rawV ? Number.parseInt(rawV, 10) : NaN;
  const requestedVersion = Number.isFinite(parsedV) && parsedV >= 1 ? parsedV : undefined;

  const existing = await readStoredShare(shareId);
  if (!existing) {
    return res.status(404).json({ error: 'Shared project not found or has been removed.', code: 'NOT_FOUND' });
  }

  const ownerToken = getHeader(req, 'x-share-owner');
  const pinHash = getHeader(req, 'x-share-pin-hash');
  if (!isReadAuthorized(existing, ownerToken, pinHash)) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json(toLockedInfo(existing));
  }

  return await resolveUnlockedRecord(existing, requestedVersion, res);
}

async function handleUnlockShare(body: ShareUnlockBody, res: VercelResponse) {
  const shareId = (body.shareId ?? '').trim();
  if (!SHARE_ID_RE.test(shareId)) {
    return res.status(400).json({ error: 'Invalid share ID.', code: 'INVALID_SHARE_ID' });
  }

  const existing = await readStoredShare(shareId);
  if (!existing) {
    return res.status(404).json({ error: 'Shared project not found or has been removed.', code: 'NOT_FOUND' });
  }

  if (!isReadAuthorized(existing, body.ownerToken, body.pinHash)) {
    return res.status(403).json({
      error: 'Incorrect PIN. Please check the PIN with the project owner and try again.',
      code: 'INVALID_PIN',
    });
  }

  const requestedVersion = typeof body.version === 'number' && body.version >= 1 ? Math.floor(body.version) : undefined;
  return await resolveUnlockedRecord(existing, requestedVersion, res);
}

async function handleAssetUpload(body: ShareAssetBody, res: VercelResponse) {
  const shareId = (body.shareId ?? '').trim();
  if (!SHARE_ID_RE.test(shareId)) {
    return res.status(400).json({ error: 'Invalid share ID for asset upload.', code: 'INVALID_SHARE_ID' });
  }
  const match = (body.dataUrl ?? '').match(DATA_URL_RE);
  if (!match) {
    return res.status(400).json({ error: 'Floor plan must be a base64 image or PDF data URL.', code: 'INVALID_DATA_URL' });
  }

  const mime = match[1].toLowerCase();
  const base64Data = match[2].replace(/\s+/g, '');
  const buffer = Buffer.from(base64Data, 'base64');
  const extFromName = (body.name ?? '').split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '');
  const ext = MIME_TO_EXT[mime] || extFromName || 'bin';
  const safeLevel = (body.level ?? 'plan').replace(/[^a-zA-Z0-9_-]/g, '');
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const pathname = `shares/${shareId}/plans/${safeLevel}-${stamp}.${ext}`;

  const uploaded = await put(pathname, buffer, {
    access: 'public',
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: mime,
  });

  return res.status(200).json({ url: uploaded.url });
}

async function handleSaveProject(body: ShareProjectBody, res: VercelResponse) {
  const shareId = (body.shareId ?? '').trim();
  if (!SHARE_ID_RE.test(shareId)) {
    return res.status(400).json({ error: 'Invalid share ID.', code: 'INVALID_SHARE_ID' });
  }
  if (!body.project || typeof body.project !== 'object' || !body.project.takeoff) {
    return res.status(400).json({ error: 'Missing valid project payload.', code: 'INVALID_PROJECT' });
  }

  const existing = await readStoredShare(shareId);
  const action = body.action === 'publish' ? 'publish' : 'save';
  const now = new Date().toISOString();

  if (existing) {
    const isOwner = Boolean(existing.ownerToken && body.ownerToken && existing.ownerToken === body.ownerToken);

    if (action === 'publish' && existing.ownerToken && !isOwner) {
      return res.status(403).json({
        error: 'Only the original project owner can change sharing permissions for this link.',
        code: 'OWNER_REQUIRED',
      });
    }

    if (!isOwner && existing.accessMode === 'view') {
      return res.status(403).json({
        error: 'This shared project is view-only. Use "Save copy to My Projects" to make your own editable copy.',
        code: 'VIEW_ONLY',
      });
    }

    if (!isOwner && existing.pinHash) {
      if (!body.authPinHash) {
        return res.status(401).json({
          error: 'Enter the access PIN to save changes to this shared project.',
          code: 'PIN_REQUIRED',
        });
      }
      if (body.authPinHash !== existing.pinHash) {
        return res.status(403).json({
          error: 'Incorrect PIN.',
          code: 'INVALID_PIN',
        });
      }
    }

    if (body.expectedUpdatedAt && existing.updatedAt !== body.expectedUpdatedAt) {
      return res.status(409).json({
        error: 'Someone else saved newer changes to this shared project. Reload latest changes or overwrite carefully.',
        code: 'CONFLICT',
        serverRecord: sanitizeShareRecord(existing),
      });
    }
  }

  const nextAccessMode: ShareAccessMode = existing
    ? action === 'publish' && (!existing.ownerToken || existing.ownerToken === body.ownerToken)
      ? body.accessMode === 'view'
        ? 'view'
        : 'edit'
      : existing.accessMode
    : body.accessMode === 'view'
      ? 'view'
      : 'edit';

  const nextPinHash = existing
    ? action === 'publish' && (!existing.ownerToken || existing.ownerToken === body.ownerToken)
      ? body.keepExistingPin
        ? existing.pinHash
        : body.pinHash
      : existing.pinHash
    : body.pinHash;

  const prevNormalized = existing ? normalizeVersions(existing) : { latestVersion: 0, versions: [] as ShareVersionSummary[] };
  const isNewVersion = !existing || Boolean(body.saveAsNewVersion);
  const nextVersion = isNewVersion ? prevNormalized.latestVersion + 1 : Math.max(1, prevNormalized.latestVersion);
  const cleanSavedBy = (body.savedBy ?? '').trim() || (existing ? 'Collaborator' : 'Project Owner');
  const cleanNote = (body.note ?? '').trim() || undefined;

  const versionEntry: ShareVersionSummary = {
    version: nextVersion,
    savedBy: cleanSavedBy,
    note: cleanNote,
    savedAt: now,
  };

  const nextVersions: ShareVersionSummary[] = isNewVersion
    ? [...prevNormalized.versions, versionEntry]
    : prevNormalized.versions.map((v) => (v.version === nextVersion ? versionEntry : v));

  if (!nextVersions.some((v) => v.version === nextVersion)) {
    nextVersions.push(versionEntry);
  }

  const nextLibraryState = body.libraryState ?? existing?.libraryState;
  const projectToStore: Project = {
    ...body.project,
    shareId,
    shareAccess: nextAccessMode,
    shareVersion: nextVersion,
    shareUpdatedAt: now,
    updatedAt: now,
  };

  const versionSnapshot: StoredVersionSnapshot = {
    version: nextVersion,
    savedBy: cleanSavedBy,
    note: cleanNote,
    savedAt: now,
    project: projectToStore,
    libraryState: nextLibraryState,
  };

  const nextRecord: StoredShareRecord = {
    locked: false,
    shareId,
    project: projectToStore,
    libraryState: nextLibraryState,
    accessMode: nextAccessMode,
    requiresPin: Boolean(nextPinHash),
    pinHash: nextPinHash,
    ownerToken: existing?.ownerToken || body.ownerToken,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    version: nextVersion,
    latestVersion: nextVersion,
    versions: nextVersions,
    savedBy: cleanSavedBy,
    note: cleanNote,
  };

  await Promise.all([
    put(versionBlobPath(shareId, nextVersion), JSON.stringify(versionSnapshot), {
      access: 'public',
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: 'application/json',
      cacheControlMaxAge: 60,
    }),
    put(shareBlobPath(shareId), JSON.stringify(nextRecord), {
      access: 'public',
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: 'application/json',
      cacheControlMaxAge: 60,
    }),
  ]);

  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json(sanitizeShareRecord(nextRecord));
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    if (req.method === 'GET') {
      return await handleGetShare(req, res);
    }

    if (req.method === 'POST') {
      const body = parseBody<ShareAssetBody | ShareProjectBody | ShareUnlockBody>(req);
      const kind = (Array.isArray(req.query.kind) ? req.query.kind[0] : req.query.kind) || body.kind || 'project';
      if (kind === 'asset') {
        return await handleAssetUpload(body as ShareAssetBody, res);
      }
      if (kind === 'unlock') {
        return await handleUnlockShare(body as ShareUnlockBody, res);
      }
      return await handleSaveProject(body as ShareProjectBody, res);
    }

    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' });
  } catch (err) {
    if (isBlobConfigError(err)) {
      return res.status(503).json({
        error: 'Vercel Blob storage is not connected yet. In Vercel Dashboard, go to Storage -> Create Database -> Blob and connect it to this project (sets BLOB_READ_WRITE_TOKEN).',
        code: 'BLOB_NOT_CONFIGURED',
      });
    }
    const message = err instanceof Error ? err.message : 'Unexpected share server error.';
    return res.status(500).json({ error: message, code: 'SERVER_ERROR' });
  }
}
