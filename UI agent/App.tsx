import React, { useEffect, useMemo, useState } from 'react';
import { newBlankRoom, parseFloorPlanFile, sampleHouseTakeoff, sanitizeRoomName } from '../Design agent/designAgent';
import {
  catalogMajorCategory,
  exportLibraryJson,
  getRoomItemIds,
  importLibraryJson,
  itemById,
  MASTER,
  mergeCatalog,
  newCustomItem,
  retailerLinks,
  ROOM_ORDER,
  splitCost,
  unitCost,
} from '../library agent/libraryAgent';
import { downloadText, exportBoqCsv, exportBoqPdf, exportBoqXlsx, exportMaterialsCsv, exportMaterialsPdf, exportMaterialsXlsx } from '../project agent/exporters';
import {
  aggregateMaterials,
  applyLibraryRatesToProject,
  categoryRank,
  classifyRoom,
  computeBoqTotals,
  defaultSettings,
  generateBoq,
  houseTotals,
  levelLabel,
  MATERIAL_CATEGORY_ORDER,
  roomGeometry,
  selectLineOption,
  setLineTotalUnitCost,
  slugifyAddress,
  syncSpec,
  syncSpecFromBoq,
  updateMaterialRate,
} from '../project agent/projectAgent';
import {
  deleteProject,
  firebaseConfigured,
  listProjects,
  loadUserLibrary,
  normalizeLoadedRooms,
  observeUser,
  saveProject,
  saveUserLibrary,
  signInEmail,
  signInGoogle,
  signOutUser,
  type AppUser,
  type UserLibraryState,
} from '../project agent/storage';
import {
  buildShareUrl,
  evaluateProjectSyncStatus,
  extractShareParamsFromSearch,
  getSavedAuthorName,
  getSessionPinHash,
  getShareOwnerToken,
  isLockedShare,
  loadSharedProject,
  mergeSharedLibraryState,
  publishSharedProject,
  saveAuthorName,
  saveSharedProjectEdit,
  ShareApiError,
  unlockSharedProject,
  type LockedShareInfo,
  type SharedProjectRecord,
} from '../project agent/shareClient';
import type { AggregatedMaterial, BoqLine, Catalog, CatalogItem, Level, Project, Room, ShareAccessMode, SpecLine } from '../project agent/types';

type Tab = 'projects' | 'takeoff' | 'specs' | 'boq' | 'materials' | 'library';
const gbp = (n: number) => '£' + Math.round(n || 0).toLocaleString('en-GB');

export function App() {
  const [user, setUser] = useState<AppUser | null>(null);
  const [tab, setTab] = useState<Tab>('projects');
  const [projects, setProjects] = useState<Project[]>([]);
  const [current, setCurrent] = useState<Project | null>(null);
  const [libState, setLibState] = useState<UserLibraryState>({ overrides: {}, custom: [], deleted: [] });

  const initialShareParams = useMemo(
    () => (typeof window !== 'undefined' ? extractShareParamsFromSearch(window.location.search) : { shareId: null }),
    [],
  );

  const [activeShareId, setActiveShareId] = useState<string | null>(initialShareParams.shareId);
  const [activeShareVersion, setActiveShareVersion] = useState<number | undefined>(initialShareParams.version);
  const [shareRecord, setShareRecord] = useState<SharedProjectRecord | null>(null);
  const [lockedShareInfo, setLockedShareInfo] = useState<LockedShareInfo | null>(null);
  const [shareLoading, setShareLoading] = useState<boolean>(Boolean(initialShareParams.shareId));
  const [shareLoadError, setShareLoadError] = useState<string | null>(null);
  const [shareSaving, setShareSaving] = useState<boolean>(false);
  const [shareSaveError, setShareSaveError] = useState<string | null>(null);
  const [shareDirty, setShareDirty] = useState<boolean>(false);
  const [sharePin, setSharePin] = useState<string>('');
  const [unlockBusy, setUnlockBusy] = useState<boolean>(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [shareConflict, setShareConflict] = useState<SharedProjectRecord | null>(null);
  const [shareSavedAt, setShareSavedAt] = useState<string | null>(null);
  const [authorName, setAuthorName] = useState<string>(() => getSavedAuthorName());
  const [bannerShareOpen, setBannerShareOpen] = useState<boolean>(false);
  const [localSyncNotice, setLocalSyncNotice] = useState<string | null>(null);
  const [localSyncConflict, setLocalSyncConflict] = useState<{ localProject: Project; cloudRecord: SharedProjectRecord } | null>(null);
  const [pendingCopy, setPendingCopy] = useState<{ project: Project; libraryState?: UserLibraryState } | null>(null);

  const isSharedMode = Boolean(activeShareId);
  const isShareOwner = Boolean(activeShareId && getShareOwnerToken(activeShareId));
  const canEditShared = Boolean(shareRecord && (shareRecord.accessMode === 'edit' || isShareOwner));

  useEffect(() => observeUser(setUser), []);

  useEffect(() => {
    if (!user) return;
    listProjects(user).then(setProjects);
    loadUserLibrary(user).then(setLibState);
    if (!authorName) {
      const derived = user.displayName || user.email?.split('@')[0] || '';
      if (derived) setAuthorName(derived);
    }
  }, [user]);

  const applyUnlockedShare = (rec: SharedProjectRecord) => {
    const norm = normalizeLoadedRooms(rec.project);
    setLockedShareInfo(null);
    setShareRecord(rec);
    setCurrent(norm);
    setShareDirty(false);
    setShareConflict(null);
    setShareSaveError(null);
    setTab((prev) =>
      prev === 'projects' || prev === 'library'
        ? norm.boq?.length
          ? 'boq'
          : norm.mode === 'quick' && !norm.takeoff.rooms.length
            ? 'specs'
            : 'takeoff'
        : prev,
    );
  };

  useEffect(() => {
    if (!activeShareId) return;
    let cancelled = false;
    setShareLoading(true);
    setShareLoadError(null);
    loadSharedProject(activeShareId, { version: activeShareVersion })
      .then((res) => {
        if (cancelled) return;
        if (isLockedShare(res)) {
          setLockedShareInfo(res);
          setShareRecord(null);
          setCurrent(null);
          return;
        }
        applyUnlockedShare(res);
      })
      .catch((err) => {
        if (cancelled) return;
        setShareLoadError(err instanceof Error ? err.message : 'Unable to load shared project.');
      })
      .finally(() => {
        if (!cancelled) setShareLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeShareId, activeShareVersion]);

  useEffect(() => {
    if (!user || !pendingCopy) return;
    (async () => {
      const existing = await listProjects(user);
      const copySlug = slugifyAddress(`${pendingCopy.project.address} (Shared copy)`, existing.map((p) => p.slug));
      const now = new Date().toISOString();
      const copyProject: Project = normalizeLoadedRooms({
        ...JSON.parse(JSON.stringify(pendingCopy.project)),
        slug: copySlug,
        shareId: undefined,
        shareAccess: undefined,
        shareVersion: undefined,
        shareUpdatedAt: undefined,
        createdAt: now,
        updatedAt: now,
      });
      if (pendingCopy.libraryState) {
        const nextLib = mergeSharedLibraryState(libState, pendingCopy.libraryState);
        setLibState(nextLib);
        await saveUserLibrary(user, nextLib);
      }
      await saveProject(user, copyProject);
      setProjects(await listProjects(user));
      setCurrent(copyProject);
      setPendingCopy(null);
      setTab(copyProject.boq?.length ? 'boq' : 'takeoff');
    })();
  }, [user, pendingCopy]);

  useEffect(() => {
    if (!isSharedMode || !shareDirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isSharedMode, shareDirty]);

  const effectiveLibState: UserLibraryState = useMemo(
    () => (shareRecord ? mergeSharedLibraryState(libState, shareRecord.libraryState) : libState),
    [libState, shareRecord],
  );

  const catalog: Catalog = useMemo(() => {
    const merged = mergeCatalog(MASTER, effectiveLibState.overrides, effectiveLibState.custom, effectiveLibState.deleted);
    if (effectiveLibState.quickRateOverrides) {
      merged.quickRates = merged.quickRates.map((q) => ({
        ...q,
        ratePerM2: effectiveLibState.quickRateOverrides?.[q.id] ?? q.ratePerM2,
      }));
    }
    return merged;
  }, [effectiveLibState]);

  const persist = async (next: Project) => {
    const cleaned = normalizeLoadedRooms(next);
    setCurrent(cleaned);
    if (isSharedMode) {
      setShareDirty(true);
      setShareSaveError(null);
      return;
    }
    if (!user) return;
    await saveProject(user, cleaned);
    setProjects(await listProjects(user));
  };

  const persistLib = async (next: UserLibraryState) => {
    setLibState(next);
    if (user) await saveUserLibrary(user, next);
  };

  const handleAuthorNameChange = (name: string) => {
    setAuthorName(name);
    saveAuthorName(name);
  };

  const exitSharedMode = () => {
    setActiveShareId(null);
    setActiveShareVersion(undefined);
    setShareRecord(null);
    setLockedShareInfo(null);
    setShareDirty(false);
    setShareSaveError(null);
    setShareConflict(null);
    setUnlockError(null);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.delete('share');
      url.searchParams.delete('v');
      window.history.replaceState({}, '', url.pathname + (url.search ? url.search : '') + url.hash);
    }
    setCurrent(null);
    setTab('projects');
  };

  const switchSharedVersion = (version?: number) => {
    if (!activeShareId) return;
    if (shareDirty && !window.confirm('You have unsaved edits on this version. Discard them and switch versions?')) {
      return;
    }
    setActiveShareVersion(version);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (version) url.searchParams.set('v', String(version));
      else url.searchParams.delete('v');
      window.history.replaceState({}, '', url.pathname + (url.search ? url.search : '') + url.hash);
    }
  };

  const reloadShared = async () => {
    if (!activeShareId) return;
    setShareLoading(true);
    setShareSaveError(null);
    setShareConflict(null);
    try {
      const res = await loadSharedProject(activeShareId, { version: activeShareVersion });
      if (isLockedShare(res)) {
        setLockedShareInfo(res);
        setShareRecord(null);
        setCurrent(null);
      } else {
        applyUnlockedShare(res);
      }
    } catch (err) {
      setShareSaveError(err instanceof Error ? err.message : 'Failed to reload shared project.');
    } finally {
      setShareLoading(false);
    }
  };

  const handleUnlockShare = async (pinAttempt: string) => {
    if (!activeShareId) return;
    setUnlockBusy(true);
    setUnlockError(null);
    try {
      const unlocked = await unlockSharedProject(activeShareId, pinAttempt, { version: activeShareVersion });
      setSharePin(pinAttempt.trim());
      applyUnlockedShare(unlocked);
    } catch (err) {
      setUnlockError(err instanceof Error ? err.message : 'Unable to unlock project.');
    } finally {
      setUnlockBusy(false);
    }
  };

  const handleSaveShared = async (
    overrideProject?: Project,
    opts?: { forceOverwrite?: boolean; saveAsNewVersion?: boolean; note?: string; savedBy?: string },
  ) => {
    const targetProject = overrideProject ?? current;
    if (!activeShareId || !targetProject) return;
    setShareSaving(true);
    setShareSaveError(null);
    try {
      const resolvedAuthor = (opts?.savedBy ?? authorName).trim() || user?.displayName || user?.email?.split('@')[0] || 'Collaborator';
      const updated = await saveSharedProjectEdit(targetProject, {
        shareId: activeShareId,
        pin: sharePin || undefined,
        pinHash: getSessionPinHash(activeShareId),
        libraryState: shareRecord?.libraryState ?? effectiveLibState,
        expectedUpdatedAt: opts?.forceOverwrite ? shareConflict?.updatedAt : shareRecord?.updatedAt,
        saveAsNewVersion: opts?.saveAsNewVersion ?? false,
        savedBy: resolvedAuthor,
        note: opts?.note,
      });
      setShareRecord(updated);
      setActiveShareVersion(updated.version);
      if (typeof window !== 'undefined' && opts?.saveAsNewVersion) {
        const url = new URL(window.location.href);
        url.searchParams.delete('v');
        window.history.replaceState({}, '', url.pathname + (url.search ? url.search : '') + url.hash);
      }
      setCurrent(normalizeLoadedRooms(updated.project));
      setShareDirty(false);
      setShareConflict(null);
      setShareSavedAt(new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
      return updated;
    } catch (err) {
      if (err instanceof ShareApiError && err.code === 'CONFLICT' && err.serverRecord) {
        setShareConflict(err.serverRecord);
      }
      setShareSaveError(err instanceof Error ? err.message : 'Failed to save shared project.');
      return undefined;
    } finally {
      setShareSaving(false);
    }
  };

  const applyCloudRecordToLocalProject = async (cloudRec: SharedProjectRecord) => {
    const synced = normalizeLoadedRooms({
      ...cloudRec.project,
      slug: current?.slug || cloudRec.project.slug,
      shareId: cloudRec.shareId,
      shareAccess: cloudRec.accessMode,
      shareVersion: cloudRec.latestVersion,
      shareUpdatedAt: cloudRec.updatedAt,
    });
    setCurrent(synced);
    setLocalSyncConflict(null);
    setLocalSyncNotice(
      `Synced cloud version V${cloudRec.latestVersion}${cloudRec.savedBy ? ` (saved by ${cloudRec.savedBy})` : ''}.`,
    );
    if (cloudRec.libraryState && user) {
      await persistLib(mergeSharedLibraryState(libState, cloudRec.libraryState));
    }
    if (user) {
      await saveProject(user, synced);
      setProjects(await listProjects(user));
    }
  };

  const handleOpenLocalProject = async (p: Project) => {
    const norm = normalizeLoadedRooms(p);
    setLocalSyncNotice(null);
    setLocalSyncConflict(null);
    setCurrent(norm);
    setTab(norm.mode === 'quick' && !norm.takeoff.rooms.length ? 'specs' : 'takeoff');

    if (!norm.shareId) return;
    try {
      const res = await loadSharedProject(norm.shareId);
      if (isLockedShare(res)) return;
      const syncStatus = evaluateProjectSyncStatus(norm, res);
      if (syncStatus === 'cloud_newer_clean') {
        const synced = normalizeLoadedRooms({
          ...res.project,
          slug: norm.slug,
          shareId: res.shareId,
          shareAccess: res.accessMode,
          shareVersion: res.latestVersion,
          shareUpdatedAt: res.updatedAt,
        });
        setCurrent(synced);
        setLocalSyncNotice(
          `Auto-synced latest cloud changes (V${res.latestVersion}${res.savedBy ? ` by ${res.savedBy}` : ''}).`,
        );
        if (res.libraryState && user) {
          await persistLib(mergeSharedLibraryState(libState, res.libraryState));
        }
        if (user) {
          await saveProject(user, synced);
          setProjects(await listProjects(user));
        }
      } else if (syncStatus === 'diverged') {
        setLocalSyncConflict({ localProject: norm, cloudRecord: res });
      }
    } catch {
      // Offline or share deleted; keep local copy open silently
    }
  };

  const handleSaveCopyToMyProjects = async () => {
    if (!current) return;
    const copyPayload = {
      project: current,
      libraryState: shareRecord?.libraryState,
    };
    if (!user) {
      setPendingCopy(copyPayload);
      exitSharedMode();
      return;
    }
    const existing = await listProjects(user);
    const copySlug = slugifyAddress(`${current.address} (Copy)`, existing.map((p) => p.slug));
    const now = new Date().toISOString();
    const copyProject: Project = normalizeLoadedRooms({
      ...JSON.parse(JSON.stringify(current)),
      slug: copySlug,
      shareId: undefined,
      shareAccess: undefined,
      shareVersion: undefined,
      shareUpdatedAt: undefined,
      createdAt: now,
      updatedAt: now,
    });
    if (shareRecord?.libraryState) {
      await persistLib(mergeSharedLibraryState(libState, shareRecord.libraryState));
    }
    await saveProject(user, copyProject);
    setProjects(await listProjects(user));
    exitSharedMode();
    setCurrent(copyProject);
    setTab(copyProject.boq?.length ? 'boq' : 'takeoff');
  };

  if (isSharedMode && shareLoading) {
    return (
      <div className="login">
        <div className="card">
          <h2>Loading shared project…</h2>
          <p className="sub">Checking access permissions on Vercel Blob.</p>
        </div>
      </div>
    );
  }

  if (isSharedMode && lockedShareInfo) {
    return (
      <SharePinGate
        info={lockedShareInfo}
        busy={unlockBusy}
        error={unlockError}
        onUnlock={handleUnlockShare}
        onExit={exitSharedMode}
      />
    );
  }

  if (isSharedMode && shareLoadError) {
    return (
      <div className="login">
        <div className="card">
          <h2>Shared project unavailable</h2>
          <p className="sub" style={{ color: '#b42318' }}>
            {shareLoadError}
          </p>
          <div className="row" style={{ marginTop: 12 }}>
            <button className="btn pri" onClick={reloadShared}>
              Try again
            </button>
            <button className="btn" onClick={exitSharedMode}>
              Go to my projects
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!isSharedMode && !user) return <LoginView onSignedIn={setUser} />;

  return (
    <div>
      <header>
        <h1>Renovation Estimation Agent</h1>
        <span className="proj">
          {current ? <b>{current.address}</b> : 'No project open'}
        </span>
        {isSharedMode ? (
          <>
            <span className="pill" style={{ background: canEditShared ? '#e7f6ec' : '#fef3c7', color: canEditShared ? '#17663c' : '#92400e' }}>
              {canEditShared ? 'Shared · Editable' : 'Shared · View only'}
            </span>
            {user && <span className="muted">{user.email}</span>}
          </>
        ) : (
          user && (
            <>
              <span className="pill">{user.mode === 'firebase' ? 'Firebase' : 'Local account'}</span>
              <span className="muted">{user.email}</span>
              <button className="btn" onClick={() => signOutUser().then(() => setUser(null))}>
                Sign out
              </button>
            </>
          )
        )}
      </header>

      {isSharedMode && shareRecord && (
        <SharedProjectBanner
          record={shareRecord}
          canEdit={canEditShared}
          isOwner={isShareOwner}
          dirty={shareDirty}
          saving={shareSaving}
          savedAt={shareSavedAt}
          error={shareSaveError}
          conflict={shareConflict}
          pin={sharePin}
          authorName={authorName}
          onPinChange={setSharePin}
          onAuthorNameChange={handleAuthorNameChange}
          onSwitchVersion={switchSharedVersion}
          onSave={() => handleSaveShared()}
          onOpenSaveNewVersion={() => setBannerShareOpen(true)}
          onReload={reloadShared}
          onOverwriteConflict={() => handleSaveShared(undefined, { forceOverwrite: true })}
          onSaveCopy={handleSaveCopyToMyProjects}
          onExit={exitSharedMode}
        />
      )}

      {!isSharedMode && (localSyncNotice || localSyncConflict) && (
        <div
          style={{
            background: localSyncConflict ? '#fffbeb' : '#ecfdf5',
            borderBottom: `1px solid ${localSyncConflict ? '#fde68a' : '#a7f3d0'}`,
            padding: '10px 20px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
            fontSize: 13,
          }}
        >
          {localSyncConflict ? (
            <>
              <span style={{ color: '#92400e' }}>
                <b>Cloud link has newer version V{localSyncConflict.cloudRecord.latestVersion}</b>
                {localSyncConflict.cloudRecord.savedBy ? ` (saved by ${localSyncConflict.cloudRecord.savedBy})` : ''}, and you also have local changes.
              </span>
              <div className="row" style={{ gap: 8 }}>
                <button className="btn pri" onClick={() => applyCloudRecordToLocalProject(localSyncConflict.cloudRecord)}>
                  Load Cloud V{localSyncConflict.cloudRecord.latestVersion}
                </button>
                <button className="btn" onClick={() => setLocalSyncConflict(null)}>
                  Keep my local edits
                </button>
              </div>
            </>
          ) : (
            <>
              <span style={{ color: '#065f46' }}>✓ {localSyncNotice}</span>
              <button className="btn" onClick={() => setLocalSyncNotice(null)}>
                Dismiss
              </button>
            </>
          )}
        </div>
      )}

      <nav>
        {!isSharedMode && (
          <button className={tab === 'projects' ? 'on' : ''} onClick={() => setTab('projects')}>
            Projects
          </button>
        )}
        <button className={tab === 'takeoff' ? 'on' : ''} disabled={!current} onClick={() => setTab('takeoff')}>
          1 · Measurement
        </button>
        <button className={tab === 'specs' ? 'on' : ''} disabled={!current} onClick={() => setTab('specs')}>
          2 · Specification
        </button>
        <button className={tab === 'boq' ? 'on' : ''} disabled={!current} onClick={() => setTab('boq')}>
          3 · Bill of Quantities
        </button>
        <button className={tab === 'materials' ? 'on' : ''} disabled={!current} onClick={() => setTab('materials')}>
          4 · Material Schedule
        </button>
        <span className="sp" />
        {!isSharedMode && (
          <button className={tab === 'library' ? 'on' : ''} onClick={() => setTab('library')}>
            Library ({catalog.items.length})
          </button>
        )}
      </nav>

      <main>
        {!isSharedMode && tab === 'projects' && user && (
          <ProjectsView
            catalog={catalog}
            projects={projects}
            onOpen={handleOpenLocalProject}
            onCreate={async (p) => {
              await persist(p);
              setTab('takeoff');
            }}
            onImport={async (p) => {
              await persist(p);
              setTab(p.mode === 'quick' && !p.takeoff.rooms.length ? 'specs' : 'takeoff');
            }}
            onDelete={async (slug) => {
              await deleteProject(user, slug);
              if (current?.slug === slug) setCurrent(null);
              setProjects(await listProjects(user));
            }}
            onDuplicate={async (p) => {
              const baseAddress = `${p.address} (Copy)`;
              const existingSlugs = projects.map((x) => x.slug);
              const newSlug = slugifyAddress(baseAddress, existingSlugs);
              const dup: Project = {
                ...JSON.parse(JSON.stringify(p)),
                address: baseAddress,
                slug: newSlug,
                shareId: undefined,
                shareAccess: undefined,
                shareVersion: undefined,
                shareUpdatedAt: undefined,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              };
              await saveProject(user, dup);
              const updatedList = await listProjects(user);
              setProjects(updatedList);
            }}
            onRename={async (p, newAddress) => {
              const trimmed = newAddress.trim();
              if (!trimmed || trimmed === p.address) return;
              const otherSlugs = projects.filter((x) => x.slug !== p.slug).map((x) => x.slug);
              const newSlug = slugifyAddress(trimmed, otherSlugs);
              const renamed: Project = {
                ...JSON.parse(JSON.stringify(p)),
                address: trimmed,
                slug: newSlug,
                updatedAt: new Date().toISOString(),
              };
              if (newSlug !== p.slug) {
                await deleteProject(user, p.slug);
              }
              await saveProject(user, renamed);
              if (current?.slug === p.slug) {
                setCurrent(renamed);
              }
              const updatedList = await listProjects(user);
              setProjects(updatedList);
            }}
          />
        )}
        {tab === 'takeoff' && current && (
          <MeasurementView
            project={current}
            catalog={catalog}
            onChange={(next) => persist(next)}
            onNext={() => {
              const spec = syncSpec(current, catalog);
              persist({ ...current, spec, boq: generateBoq({ ...current, spec }, catalog) });
              setTab('specs');
            }}
          />
        )}
        {tab === 'specs' && current && (
          <SpecificationView
            project={current}
            catalog={catalog}
            onChange={(next) => persist(next)}
            onNext={(next) => {
              const boq = generateBoq(next, catalog);
              persist({ ...next, boq });
              setTab('boq');
            }}
          />
        )}
        {tab === 'boq' && current && (
          <BoqView
            project={current}
            catalog={catalog}
            libState={effectiveLibState}
            onChange={persist}
            onNext={() => setTab('materials')}
            isSharedMode={isSharedMode}
            canSaveShared={canEditShared}
            shareSaving={shareSaving}
            shareRecord={shareRecord}
            authorName={authorName}
            onAuthorNameChange={handleAuthorNameChange}
            onSaveShared={isSharedMode ? handleSaveShared : undefined}
            onSharePublished={(rec) => {
              if (isSharedMode) {
                setShareRecord(rec);
                setActiveShareVersion(rec.version);
                setShareDirty(false);
              }
            }}
            onSwitchVersion={isSharedMode ? switchSharedVersion : undefined}
          />
        )}
        {tab === 'materials' && current && <MaterialScheduleView project={current} catalog={catalog} onChange={persist} />}
        {!isSharedMode && tab === 'library' && (
          <LibraryView
            catalog={catalog}
            state={libState}
            onChange={persistLib}
            onUpdateProject={async () => {
              await persistLib(libState);
              if (user) {
                const all = await listProjects(user);
                for (const p of all) {
                  await saveProject(user, applyLibraryRatesToProject(p, catalog));
                }
                setProjects(await listProjects(user));
              }
              if (current) {
                const updatedCurrent = applyLibraryRatesToProject(current, catalog);
                await persist(updatedCurrent);
              }
            }}
          />
        )}
      </main>

      {isSharedMode && bannerShareOpen && current && shareRecord && (
        <ShareProjectModal
          project={current}
          lines={current.boq ?? generateBoq(current, catalog)}
          catalog={catalog}
          libState={effectiveLibState}
          shareRecord={shareRecord}
          isSharedMode
          canEditShared={canEditShared}
          authorName={authorName}
          activePin={sharePin}
          onAuthorNameChange={handleAuthorNameChange}
          onClose={() => setBannerShareOpen(false)}
          onPublished={(rec) => {
            setShareRecord(rec);
            setActiveShareVersion(rec.version);
            setCurrent(normalizeLoadedRooms(rec.project));
            setShareDirty(false);
            setShareSavedAt(new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
          }}
          onSwitchVersion={switchSharedVersion}
        />
      )}
    </div>
  );
}

function SharePinGate({
  info,
  busy,
  error,
  onUnlock,
  onExit,
}: {
  info: LockedShareInfo;
  busy: boolean;
  error: string | null;
  onUnlock: (pin: string) => void;
  onExit: () => void;
}) {
  const [pinInput, setPinInput] = useState('');
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="pin-gate-title">
      <div className="card modal" style={{ maxWidth: 420, width: '92vw' }}>
        <h2 id="pin-gate-title" style={{ marginTop: 0, marginBottom: 6 }}>
          Enter PIN to view shared project
        </h2>
        <p className="sub" style={{ marginBottom: 14 }}>
          This shared renovation project (V{info.latestVersion} · {info.accessMode === 'edit' ? 'Editable' : 'View-only'}) is protected by a PIN set by the creator. Floor plans and cost data stay hidden until unlocked.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (pinInput.trim()) onUnlock(pinInput);
          }}
        >
          <label style={{ display: 'block', marginBottom: 6 }}>Access PIN</label>
          <input
            type="password"
            autoFocus
            inputMode="numeric"
            placeholder="Enter PIN"
            value={pinInput}
            onChange={(e) => setPinInput(e.target.value)}
            style={{ width: '100%', marginBottom: 12 }}
          />
          {error && (
            <div style={{ padding: '8px 10px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8, color: '#991b1b', fontSize: 13, marginBottom: 12 }}>
              ⚠ {error}
            </div>
          )}
          <div className="row" style={{ gap: 8 }}>
            <button type="submit" className="btn pri" disabled={busy || !pinInput.trim()}>
              {busy ? 'Checking PIN…' : 'Unlock project'}
            </button>
            <button type="button" className="btn" onClick={onExit}>
              Go to my projects
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function SharedProjectBanner({
  record,
  canEdit,
  isOwner,
  dirty,
  saving,
  savedAt,
  error,
  conflict,
  pin,
  authorName,
  onPinChange,
  onAuthorNameChange,
  onSwitchVersion,
  onSave,
  onOpenSaveNewVersion,
  onReload,
  onOverwriteConflict,
  onSaveCopy,
  onExit,
}: {
  record: SharedProjectRecord;
  canEdit: boolean;
  isOwner: boolean;
  dirty: boolean;
  saving: boolean;
  savedAt: string | null;
  error: string | null;
  conflict: SharedProjectRecord | null;
  pin: string;
  authorName: string;
  onPinChange: (v: string) => void;
  onAuthorNameChange: (v: string) => void;
  onSwitchVersion: (v?: number) => void;
  onSave: () => void;
  onOpenSaveNewVersion: () => void;
  onReload: () => void;
  onOverwriteConflict: () => void;
  onSaveCopy: () => void;
  onExit: () => void;
}) {
  const updatedDisplay = new Date(record.updatedAt).toLocaleString('en-GB', {
    dateStyle: 'short',
    timeStyle: 'short',
  });
  const isHistorical = record.version < record.latestVersion;
  const sortedVersions = [...record.versions].sort((a, b) => b.version - a.version);
  return (
    <div
      style={{
        background: '#f5f8ff',
        borderBottom: '1px solid #d5e1fb',
        padding: '10px 20px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <span style={{ fontSize: 13 }}>
            <b>Shared V{record.version}</b>
            {record.savedBy ? ` by ${record.savedBy}` : ''} · {updatedDisplay}
          </span>
          <select
            aria-label="Select shared version"
            value={record.version}
            onChange={(e) => {
              const v = Number.parseInt(e.target.value, 10);
              onSwitchVersion(v === record.latestVersion ? undefined : v);
            }}
            style={{ padding: '4px 8px', fontSize: 12 }}
          >
            {sortedVersions.map((v) => (
              <option key={v.version} value={v.version}>
                V{v.version} — {v.savedBy}
                {v.note ? ` (${v.note})` : ''}
                {v.version === record.latestVersion ? ' [Latest]' : ''}
              </option>
            ))}
          </select>
          {isHistorical && (
            <button className="btn" onClick={() => onSwitchVersion(undefined)} style={{ padding: '4px 10px', fontSize: 12 }}>
              Jump to Latest (V{record.latestVersion})
            </button>
          )}
          {record.project.planFiles && record.project.planFiles.length > 0 && (
            <span className="pill" style={{ background: '#eef2ff', color: '#3730a3' }}>
              {record.project.planFiles.length} floor plan(s)
            </span>
          )}
          {dirty && (
            <span className="pill" style={{ background: '#fef3c7', color: '#92400e' }}>
              Unsaved changes
            </span>
          )}
          {!dirty && savedAt && (
            <span className="note" style={{ color: '#17663c', fontWeight: 600 }}>
              ✓ Saved ({savedAt})
            </span>
          )}
        </div>

        <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {canEdit && (
            <input
              type="text"
              placeholder="Your name"
              value={authorName}
              onChange={(e) => onAuthorNameChange(e.target.value)}
              style={{ width: 130, padding: '6px 8px' }}
              aria-label="Your name"
            />
          )}
          {canEdit && record.requiresPin && !isOwner && !getSessionPinHash(record.shareId) && (
            <input
              type="password"
              placeholder="Access PIN"
              value={pin}
              onChange={(e) => onPinChange(e.target.value)}
              style={{ width: 100, padding: '6px 8px' }}
              aria-label="Access PIN"
            />
          )}
          {canEdit && !isHistorical && (
            <button className="btn" disabled={saving} onClick={onSave}>
              {saving ? 'Saving…' : dirty ? `Save V${record.version}*` : `Save V${record.version}`}
            </button>
          )}
          {canEdit && (
            <button className="btn pri" disabled={saving} onClick={onOpenSaveNewVersion}>
              Save as V{record.latestVersion + 1} &amp; Share
            </button>
          )}
          <button className="btn" disabled={saving} onClick={onReload} title="Fetch latest saved version from cloud">
            ↻ Reload latest
          </button>
          <button className="btn" onClick={onSaveCopy} title="Save a personal copy into your own projects">
            Save copy to My Projects
          </button>
          <button className="btn" onClick={onExit}>
            Exit share
          </button>
        </div>
      </div>

      {error && (
        <div style={{ fontSize: 13, color: '#b42318', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span>⚠ {error}</span>
          {conflict && (
            <>
              <button className="btn" onClick={onReload}>
                Load their newer version
              </button>
              <button className="btn" onClick={onOverwriteConflict}>
                Overwrite with my changes
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/* ==================== LOGIN ==================== */
function LoginView({ onSignedIn }: { onSignedIn: (u: AppUser) => void }) {
  const [email, setEmail] = useState('user@example.com');
  const [password, setPassword] = useState('');
  const [create, setCreate] = useState(false);
  const [err, setErr] = useState('');
  return (
    <main style={{ maxWidth: 420, marginTop: 72 }}>
      <div className="card">
        <h2>Renovation Estimation Agent</h2>
        <p className="sub">Sign in to access your isolated project folders and custom cost library.</p>
        {err && <div className="banner">{err}</div>}
        <div style={{ marginBottom: 12 }}>
          <label>Email</label>
          <input style={{ width: '100%' }} value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        {firebaseConfigured && (
          <div style={{ marginBottom: 12 }}>
            <label>Password</label>
            <input type="password" style={{ width: '100%' }} value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
        )}
        <div className="row" style={{ marginTop: 12 }}>
          <button
            className="btn pri"
            onClick={() =>
              signInEmail(email, password, create)
                .then(onSignedIn)
                .catch((e) => setErr(e.message))
            }
          >
            {create ? 'Create account' : 'Sign in with email'}
          </button>
          {firebaseConfigured && (
            <>
              <button className="btn" onClick={() => signInGoogle().then(onSignedIn).catch((e) => setErr(e.message))}>
                Sign in with Google
              </button>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <input type="checkbox" checked={create} onChange={(e) => setCreate(e.target.checked)} /> New account
              </label>
            </>
          )}
        </div>
        {!firebaseConfigured && (
          <p className="note" style={{ marginTop: 14 }}>
            Running in local-account mode (projects are isolated per email in this browser). Add <code>VITE_FIREBASE_*</code> keys in <code>.env</code> to enable cloud Firebase Auth &amp; Firestore.
          </p>
        )}
      </div>
    </main>
  );
}

/* ==================== PROJECTS / NEW ==================== */
function ProjectsView({
  catalog,
  projects,
  onOpen,
  onCreate,
  onDelete,
  onDuplicate,
  onRename,
  onImport,
}: {
  catalog: Catalog;
  projects: Project[];
  onOpen: (p: Project) => void;
  onCreate: (p: Project) => void | Promise<void>;
  onDelete: (slug: string) => void;
  onDuplicate: (p: Project) => void;
  onRename: (p: Project, newAddress: string) => void;
  onImport: (p: Project) => void;
}) {
  const [address, setAddress] = useState('');
  const [mode, setMode] = useState<'detailed' | 'quick'>('detailed');
  const [renaming, setRenaming] = useState<{ project: Project; address: string } | null>(null);
  const [floors, setFloors] = useState<{ level: Level; file?: File; dataUrl?: string; rooms?: Room[]; status?: string }[]>([
    { level: 'GF' },
    { level: '1F' },
  ]);
  const [analyzing, setAnalyzing] = useState<{
    progress: number;
    stage: string;
    currentFloor: string;
    completed: { level: Level; count: number }[];
  } | null>(null);
  const [qArea, setQArea] = useState(95);
  const [qId, setQId] = useState(catalog.quickRates[1]?.id || 'mid');
  const [openDef, setOpenDef] = useState<string | null>(null);
  const selectedRate = catalog.quickRates.find((r) => r.id === qId) ?? catalog.quickRates[0];

  const handleUpload = async (idx: number, file: File) => {
    const dataUrl = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : URL.createObjectURL(file));
      reader.onerror = () => resolve(URL.createObjectURL(file));
      reader.readAsDataURL(file);
    });
    setFloors((f) =>
      f.map((x, i) =>
        i === idx
          ? {
              ...x,
              file,
              dataUrl,
              rooms: undefined,
              status: 'Uploaded — click Create project & continue to analyze',
            }
          : x,
      ),
    );
  };

  const handleRemoveUpload = (idx: number) => {
    setFloors((f) => f.map((x, i) => (i === idx ? { level: x.level } : x)));
  };

  const buildProject = (
    takeoff = { rooms: floors.flatMap((f) => f.rooms ?? []) },
    floorsSnapshot = floors,
  ): Project => {
    const slug = slugifyAddress(address, projects.map((p) => p.slug));
    const settings = defaultSettings(catalog);
    const rooms: Room[] =
      takeoff.rooms.length > 0
        ? takeoff.rooms
        : mode === 'quick'
          ? [
              {
                id: 'gf-main',
                level: 'GF',
                name: 'Whole property (rough area)',
                type: 'living',
                isUnnamed: false,
                missingDimOnPlan: false,
                planArea: qArea,
                length: Math.round(Math.sqrt(qArea) * 10) / 10,
                width: Math.round((qArea / Math.sqrt(qArea)) * 10) / 10,
                height: catalog.presets.defaultCeilingHeight,
                doors: 6,
                windows: 8,
                windowWidth: 1.2,
              },
            ]
          : [newBlankRoom('GF', 1, catalog.presets.defaultCeilingHeight)];
    const base: Project = {
      slug,
      address: address.trim() || 'Untitled project',
      mode,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      quick: mode === 'quick' ? { floorArea: qArea, rateId: selectedRate.id, ratePerM2: selectedRate.ratePerM2 } : undefined,
      settings,
      takeoff: { rooms },
      planFiles: floorsSnapshot
        .filter((f) => f.file)
        .map((f) => ({ level: f.level, name: f.file!.name, url: f.dataUrl || URL.createObjectURL(f.file!) })),
    };
    base.spec = syncSpec(base, catalog);
    base.boq = generateBoq(base, catalog);
    return base;
  };

  const handleCreateProject = async () => {
    const uploadedFloors = mode === 'detailed' ? floors.filter((f) => f.file) : [];
    if (uploadedFloors.length === 0) {
      onCreate(buildProject());
      return;
    }

    const updatedFloors = [...floors];
    const completed: { level: Level; count: number }[] = [];
    setAnalyzing({
      progress: 4,
      stage: 'Preparing floor plan analysis…',
      currentFloor: `${levelLabel(uploadedFloors[0].level)} (${uploadedFloors[0].file!.name})`,
      completed: [],
    });

    try {
      for (let idx = 0; idx < uploadedFloors.length; idx++) {
        const target = uploadedFloors[idx];
        const floorIndex = updatedFloors.findIndex((f) => f === target);
        const file = target.file!;
        const floorLabel = `${levelLabel(target.level)} (${file.name})`;

        let extracted: Room[];
        if (target.rooms && target.rooms.length > 0) {
          extracted = target.rooms;
          const pct = Math.round(((idx + 1) / uploadedFloors.length) * 95);
          setAnalyzing({
            progress: pct,
            stage: 'Loaded extracted rooms',
            currentFloor: floorLabel,
            completed: [...completed],
          });
        } else {
          try {
            const parsed = await parseFloorPlanFile(
              file,
              target.level,
              catalog.presets.defaultCeilingHeight,
              (subPct, stage) => {
                const overall = Math.min(95, Math.max(4, Math.round(((idx + subPct / 100) / uploadedFloors.length) * 95)));
                setAnalyzing({
                  progress: overall,
                  stage,
                  currentFloor: floorLabel,
                  completed: [...completed],
                });
              },
            );
            extracted = parsed.length ? parsed : [newBlankRoom(target.level, 1, catalog.presets.defaultCeilingHeight)];
          } catch {
            extracted = [newBlankRoom(target.level, 1, catalog.presets.defaultCeilingHeight)];
          }
        }

        if (floorIndex >= 0) {
          updatedFloors[floorIndex] = {
            ...updatedFloors[floorIndex],
            rooms: extracted,
            status: `${extracted.length} room(s) extracted from plan`,
          };
        }
        completed.push({ level: target.level, count: extracted.length });
        setAnalyzing({
          progress: Math.round(((idx + 1) / uploadedFloors.length) * 95),
          stage: `Extracted ${extracted.length} room(s) from ${levelLabel(target.level)}`,
          currentFloor: floorLabel,
          completed: [...completed],
        });
      }

      setFloors(updatedFloors);
      setAnalyzing({
        progress: 100,
        stage: 'Building room schedule & opening project…',
        currentFloor: 'Finalizing',
        completed: [...completed],
      });

      const proj = buildProject({ rooms: updatedFloors.flatMap((f) => f.rooms ?? []) }, updatedFloors);
      await onCreate(proj);
    } finally {
      setAnalyzing(null);
    }
  };

  const importTakeoffJson = (file: File) => {
    file.text().then((txt) => {
      const data = JSON.parse(txt);
      const rooms: Room[] = Array.isArray(data) ? data : data.rooms;
      if (Array.isArray(rooms)) onCreate(buildProject({ rooms }));
    });
  };

  return (
    <>
      <div className="card">
        <h2>New project</h2>
        <p className="sub">Each property address is stored in its own isolated project folder.</p>
        <div style={{ marginBottom: 16 }}>
          <label>Property address</label>
          <input
            className="wide"
            placeholder="Enter property address"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
        </div>

        <div className="tabs2">
          <button className={mode === 'detailed' ? 'on' : ''} onClick={() => setMode('detailed')}>
            Detailed (floor plans)
          </button>
          <button className={mode === 'quick' ? 'on' : ''} onClick={() => setMode('quick')}>
            Quick estimate (£/m²)
          </button>
        </div>

        {mode === 'detailed' ? (
          <div>
            <div className="row">
              {floors.map((f, i) => (
                <label key={i} className="drop" style={{ position: 'relative' }}>
                  {f.file && (
                    <button
                      type="button"
                      className="btn"
                      style={{
                        position: 'absolute',
                        top: 6,
                        right: 6,
                        padding: '2px 7px',
                        fontSize: 13,
                        lineHeight: 1,
                        borderRadius: 999,
                      }}
                      title={`Remove uploaded ${f.level} plan`}
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        handleRemoveUpload(i);
                      }}
                    >
                      ×
                    </button>
                  )}
                  <b>{levelLabel(f.level)} plan</b>
                  <br />
                  Vector PDF / JPG / PNG
                  <br />
                  <br />
                  <input
                    type="file"
                    accept=".pdf,image/*"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) handleUpload(i, file);
                      e.currentTarget.value = '';
                    }}
                  />
                  <span className="btn">{f.file ? f.file.name : 'Upload floor plan'}</span>
                  {f.status && <div className="note" style={{ marginTop: 6 }}>{f.status}</div>}
                </label>
              ))}
              <div className="drop">
                <b>Add floor</b>
                <br />
                2F, Loft, Basement…
                <br />
                <br />
                <button className="btn" onClick={() => setFloors([...floors, { level: `${floors.length}F` }])}>
                  + Add floor
                </button>
              </div>
            </div>
            <p className="note" style={{ marginTop: 10 }}>
              No file handy? Click <b>Create project &amp; continue</b> to enter room measurements manually or upload floor plans inside the Measurement tab, or{' '}
              <label style={{ color: 'var(--brand)', textDecoration: 'underline', cursor: 'pointer', display: 'inline' }}>
                import a measurement JSON
                <input type="file" accept=".json" style={{ display: 'none' }} onChange={(e) => e.target.files?.[0] && importTakeoffJson(e.target.files[0])} />
              </label>
              .
            </p>
          </div>
        ) : (
          <div>
            <div className="row">
              <div>
                <label>Total floor area (m²)</label>
                <input type="number" value={qArea} onChange={(e) => setQArea(+e.target.value)} />
              </div>
            </div>
            <label style={{ marginTop: 14 }}>Renovation level</label>
            <div className="levels">
              {catalog.quickRates.map((r) => (
                <label key={r.id} className={`lv ${qId === r.id ? 'checked' : ''}`} onClick={() => setQId(r.id)}>
                  <input type="radio" name="lvl" checked={qId === r.id} onChange={() => setQId(r.id)} />
                  <b>{r.name}</b>
                  <span className="price">{gbp(r.ratePerM2)} /m²</span>
                  <a
                    href="#def"
                    className="def"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setOpenDef(openDef === r.id ? null : r.id);
                    }}
                  >
                    Definition
                  </a>
                  {openDef === r.id && <div className="defbox open">{r.definition}</div>}
                </label>
              ))}
            </div>
            <p style={{ margin: '14px 0 0', fontSize: 16 }}>
              Estimate (excl. VAT): <b>{gbp(qArea * selectedRate.ratePerM2)}</b>
            </p>
            <p className="note">Guide prices for 2026 UK refurbishment (editable in the Library). Continue to refine room-by-room or add whole-house items.</p>
          </div>
        )}

        <div className="actions">
          <button
            className="btn pri"
            disabled={analyzing !== null}
            onClick={handleCreateProject}
          >
            Create project &amp; continue
          </button>
        </div>
      </div>

      <div className="card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14, flexWrap: 'wrap', gap: 8 }}>
          <h3 style={{ margin: 0 }}>Your projects ({projects.length})</h3>
          <label className="btn" style={{ cursor: 'pointer', margin: 0, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            📥 Import project (.json)
            <input
              type="file"
              accept=".json"
              style={{ display: 'none' }}
              onChange={async (e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                try {
                  const text = await file.text();
                  const parsed = JSON.parse(text) as Project;
                  if (!parsed || !parsed.address || !parsed.takeoff) {
                    alert('Invalid renovation project JSON file.');
                    return;
                  }
                  onImport(parsed);
                } catch {
                  alert('Failed to parse project JSON file.');
                }
                e.target.value = '';
              }}
            />
          </label>
        </div>
        {!projects.length ? (
          <p className="muted">No saved projects yet.</p>
        ) : (
          <div style={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
            <table>
              <thead>
                <tr>
                  <th>Address</th>
                  <th>Folder</th>
                  <th>Updated</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {projects.map((p) => (
                  <tr key={p.slug}>
                    <td>
                      <a
                        href="#open"
                        onClick={(e) => {
                          e.preventDefault();
                          onOpen(p);
                        }}
                      >
                        <b>{p.address}</b>
                      </a>
                    </td>
                    <td className="muted">/projects/{p.slug}/</td>
                    <td>{p.updatedAt.slice(0, 10)}</td>
                    <td className="n">
                      <div className="row" style={{ justifyContent: 'flex-end', gap: 6, flexWrap: 'nowrap' }}>
                        <button
                          className="btn"
                          title="Export full project JSON backup"
                          onClick={() => {
                            const filename = `${p.slug || 'project'}.renovation.json`;
                            downloadText(JSON.stringify(p, null, 2), filename);
                          }}
                        >
                          Export
                        </button>
                        <button className="btn" onClick={() => setRenaming({ project: p, address: p.address })}>
                          Rename
                        </button>
                        <button className="btn" onClick={() => onDuplicate(p)}>
                          Duplicate
                        </button>
                        <button className="btn" onClick={() => onDelete(p.slug)}>
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {analyzing && (
        <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="analyzing-title">
          <div className="card modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 440 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <h3 id="analyzing-title" style={{ margin: 0 }}>Analyzing</h3>
              <span style={{ fontWeight: 700, color: 'var(--brand)', fontSize: 15 }}>{analyzing.progress}%</span>
            </div>
            <p className="sub" style={{ marginBottom: 14 }}>
              {analyzing.currentFloor ? `${analyzing.currentFloor} — ` : ''}
              {analyzing.stage}
            </p>
            <div
              className="progress-track"
              role="progressbar"
              aria-valuenow={analyzing.progress}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div className="progress-fill" style={{ width: `${analyzing.progress}%` }} />
            </div>
            {analyzing.completed.length > 0 && (
              <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 4 }}>
                {analyzing.completed.map((c) => (
                  <div key={c.level} className="note" style={{ color: '#17663c', fontWeight: 500 }}>
                    ✓ {levelLabel(c.level)}: {c.count} room(s) extracted
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {renaming && (
        <div className="modal-bg" onClick={() => setRenaming(null)}>
          <div className="card modal" onClick={(e) => e.stopPropagation()}>
            <h3>Rename project</h3>
            <p className="sub">Update the property address for this project.</p>
            <div style={{ marginBottom: 16 }}>
              <label>Property address</label>
              <input
                className="wide"
                autoFocus
                value={renaming.address}
                onChange={(e) => setRenaming({ ...renaming, address: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    onRename(renaming.project, renaming.address);
                    setRenaming(null);
                  } else if (e.key === 'Escape') {
                    setRenaming(null);
                  }
                }}
              />
            </div>
            <div className="actions">
              <button className="btn" onClick={() => setRenaming(null)}>
                Cancel
              </button>
              <button
                className="btn pri"
                disabled={!renaming.address.trim() || renaming.address.trim() === renaming.project.address}
                onClick={() => {
                  onRename(renaming.project, renaming.address);
                  setRenaming(null);
                }}
              >
                Rename
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/* ==================== STEP 1: MEASUREMENT ==================== */
const LEVEL_RANK: Record<string, number> = { B: 0, Basement: 0, GF: 1, '1F': 2, '2F': 3, '3F': 4, LOFT: 5 };

interface PlanInfo {
  level: Level;
  name: string;
  url: string;
  isDefault: boolean;
  isPdf: boolean;
}

function getPlanInfo(project: Project, level: Level): PlanInfo {
  const custom = project.planFiles?.find((p) => p.level === level && p.url);
  if (custom && custom.url) {
    const isPdf = custom.url.startsWith('data:application/pdf') || custom.name.toLowerCase().endsWith('.pdf') || /\.pdf(\?|$)/i.test(custom.url);
    return { level, name: custom.name, url: custom.url, isDefault: false, isPdf };
  }
  return { level, name: `${level} Plan`, url: '', isDefault: false, isPdf: false };
}

function MeasurementView({
  project,
  catalog,
  onChange,
  onNext,
}: {
  project: Project;
  catalog: Catalog;
  onChange: (p: Project) => void;
  onNext: () => void;
}) {
  // Draft state for room table edits; clicking "Save & update schematic" commits to project & schematic
  const [draftRooms, setDraftRooms] = useState<Room[]>(project.takeoff.rooms);
  const [schematicRooms, setSchematicRooms] = useState<Room[]>(project.takeoff.rooms);
  const [dirty, setDirty] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [openOpeningRoomId, setOpenOpeningRoomId] = useState<string | null>(null);
  const [modalPlanLevel, setModalPlanLevel] = useState<Level | null>(null);
  const [planViewMode, setPlanViewMode] = useState<'schematic' | Level>('schematic');
  const [parsingLevel, setParsingLevel] = useState<Level | null>(null);
  const [parseStatus, setParseStatus] = useState<string | null>(null);
  const s = project.settings;

  useEffect(() => {
    setDraftRooms(project.takeoff.rooms);
    setSchematicRooms(project.takeoff.rooms);
    setDirty(false);
  }, [project.slug, project.updatedAt]);

  const updateDraftRoom = (id: string, patch: Partial<Room>) => {
    setDraftRooms((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r;
        const merged = { ...r, ...patch };
        if (patch.name !== undefined) {
          merged.isUnnamed = /^room\s*\(\d+\)$/i.test(patch.name.trim());
          merged.type = classifyRoom(patch.name);
        }
        if (patch.length !== undefined || patch.width !== undefined) {
          merged.missingDimOnPlan = !merged.length || !merged.width;
          const rawProd = (merged.length ?? 0) * (merged.width ?? 0);
          merged.areaDiscrepancy = Boolean(rawProd && merged.planArea && Math.abs(rawProd - merged.planArea) / merged.planArea > 0.15);
          // When user types L and W manually, use calculated L*W unless they explicitly toggled planArea
          if (rawProd > 0 && patch.usePlanArea === undefined) merged.usePlanArea = false;
        }
        return merged;
      }),
    );
    setDirty(true);
  };

  const saveDimensionsAndRefreshSchematic = (
    roomsToSave = draftRooms,
    planFilesOverride?: { level: Level; name: string; url?: string }[],
  ) => {
    const cleaned = roomsToSave.map((r) => ({ ...r, name: sanitizeRoomName(r.name) }));
    const nextProj = normalizeLoadedRooms({
      ...project,
      planFiles: planFilesOverride ?? project.planFiles,
      takeoff: { rooms: cleaned },
    });
    setDraftRooms(nextProj.takeoff.rooms);
    setSchematicRooms(nextProj.takeoff.rooms);
    setDirty(false);
    setSavedAt(new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    nextProj.spec = syncSpec(nextProj, catalog);
    nextProj.boq = generateBoq(nextProj, catalog);
    onChange(nextProj);
  };

  const addRoom = (level: Level) => {
    const n = draftRooms.filter((r) => r.level === level).length + 1;
    const next = [...draftRooms, newBlankRoom(level, n, catalog.presets.defaultCeilingHeight)];
    setDraftRooms(next);
    setDirty(true);
  };

  const removeRoom = (id: string) => {
    const next = draftRooms.filter((r) => r.id !== id);
    saveDimensionsAndRefreshSchematic(next);
  };

  const uploadPlanForLevel = async (level: Level, file: File) => {
    setParsingLevel(level);
    setParseStatus(`Analyzing ${level} floor plan (${file.name})…`);
    setPlanViewMode(level);

    const dataUrl = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : URL.createObjectURL(file));
      reader.onerror = () => resolve(URL.createObjectURL(file));
      reader.readAsDataURL(file);
    });

    const nextPlanFiles = [
      ...(project.planFiles ?? []).filter((p) => p.level !== level),
      { level, name: file.name, url: dataUrl },
    ];
    // Immediately show the uploaded image in the viewer
    onChange({ ...project, planFiles: nextPlanFiles });

    try {
      const parsed = await parseFloorPlanFile(
        file,
        level,
        catalog.presets.defaultCeilingHeight,
        (pct, stage) => setParseStatus(`Analyzing ${level} floor plan (${file.name})… ${pct}% — ${stage}`),
      );
      // Keep rooms from other levels, except drop untouched blank placeholder rooms if real rooms were parsed
      const others = draftRooms.filter((r) => {
        if (r.level === level) return false;
        if (parsed.length > 0 && r.isUnnamed && r.missingDimOnPlan && !r.length && !r.width) return false;
        return true;
      });
      const nextLevelRooms = parsed.length > 0 ? parsed : [newBlankRoom(level, 1, catalog.presets.defaultCeilingHeight)];
      saveDimensionsAndRefreshSchematic([...others, ...nextLevelRooms], nextPlanFiles);
      setParseStatus(
        parsed.length > 0
          ? `✓ Extracted ${parsed.length} room(s) from ${file.name} (${level}).`
          : `Uploaded ${file.name} (${level}) — no written dimensions detected automatically; enter room L × W in the table.`,
      );
    } catch {
      const others = draftRooms.filter((r) => r.level !== level);
      saveDimensionsAndRefreshSchematic(
        others.length > 0 ? others : [newBlankRoom(level, 1, catalog.presets.defaultCeilingHeight)],
        nextPlanFiles,
      );
      setParseStatus(`Uploaded ${file.name} (${level}) for manual measurement entry.`);
    } finally {
      setParsingLevel(null);
    }
  };

  const removePlanForLevel = (level: Level) => {
    const nextPlanFiles = (project.planFiles ?? []).filter((p) => p.level !== level);
    onChange({
      ...project,
      planFiles: nextPlanFiles,
      updatedAt: new Date().toISOString(),
    });
    setParseStatus(`Removed uploaded ${level} floor plan.`);
    if (modalPlanLevel === level) {
      setModalPlanLevel(null);
    }
  };

  const loadVerifiedSurveyTakeoff = () => {
    saveDimensionsAndRefreshSchematic(sampleHouseTakeoff().rooms);
  };

  const unnamed = draftRooms.filter((r) => r.isUnnamed);
  const missingDim = draftRooms.filter((r) => r.missingDimOnPlan);
  const discrepant = draftRooms.filter((r) => r.areaDiscrepancy);
  const levels = [...new Set(draftRooms.map((r) => r.level))].sort((a, b) => (LEVEL_RANK[a] ?? 99) - (LEVEL_RANK[b] ?? 99));
  const totals = houseTotals({ rooms: draftRooms }, s);

  return (
    <>
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
        <div>
          <h2>Measurement</h2>
          <p className="sub" style={{ margin: 0 }}>
            Enter or adjust room dimensions, then click <b>Save &amp; update schematic</b> to refresh the floor plan schematic and sync specifications.
          </p>
        </div>
        <div className="row">
          <button
            className={`btn ${dirty ? 'pri' : ''}`}
            onClick={() => saveDimensionsAndRefreshSchematic()}
            title="Save all room dimensions and refresh the Floor Plan Schematic"
          >
            {dirty ? 'Save & update schematic *' : 'Save & update schematic'}
          </button>
          {(['GF', '1F'] as Level[]).map((lv) => (
            <label key={lv} className="btn">
              {parsingLevel === lv ? `Analyzing ${lv}…` : `Upload ${lv} plan`}
              <input
                type="file"
                accept=".pdf,image/*"
                style={{ display: 'none' }}
                disabled={parsingLevel !== null}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) uploadPlanForLevel(lv, file);
                  e.currentTarget.value = '';
                }}
              />
            </label>
          ))}
          <button className="btn" onClick={loadVerifiedSurveyTakeoff} title="Load the 17-room architectural survey plan with chimney breasts & ceiling heights">
            Reset to survey plan
          </button>
        </div>
      </div>

      {parseStatus && (
        <div className="note" style={{ marginBottom: 10, color: parsingLevel ? '#1a56db' : '#17663c', fontWeight: 500 }}>
          {parseStatus}
        </div>
      )}

      {savedAt && !dirty && !parseStatus && (
        <div className="note" style={{ marginBottom: 10, color: '#17663c' }}>
          ✓ Saved at {savedAt} — Floor plan schematic and room specifications updated.
        </div>
      )}

      {(unnamed.length > 0 || missingDim.length > 0 || discrepant.length > 0) && (
        <div className="banner">
          <span>
            <b>{unnamed.length + missingDim.length + discrepant.length} item(s) flagged by Design Agent:</b>{' '}
            {unnamed.length > 0 && <>Unnamed room(s) ({unnamed.map((r) => r.name).join(', ')}) — please rename · </>}
            {missingDim.length > 0 && <>Missing written L × W on ({missingDim.map((r) => r.name).join(', ')}) — type in and click Save · </>}
            {discrepant.length > 0 && (
              <>
                |L×W − Printed Area| &gt; 15% on ({discrepant.map((r) => r.name).join(', ')}) due to alcove/bay — choose Printed vs L×W in the Floor m² column.
              </>
            )}
          </span>
        </div>
      )}

      <div className="two measurement-two">
        <div className="card table-card" style={{ padding: 0, overflowX: 'auto' }}>
          <table className="tk-table">
            <thead>
              <tr>
                <th>Room name</th>
                <th className="n" title="Vertical primary span line (m)">L (m)</th>
                <th className="n" title="Horizontal primary span line (m)">W (m)</th>
                <th className="n" title="Ceiling height from plan (overrides 2.40m default)">H (m)</th>
                <th title="Click to edit Doors, Windows (W×H) & Passage (W×H)">Openings (D / W / P)</th>
                <th className="n" title="Net floor area (with L×W vs Printed m² cross-check)">Floor m²</th>
                <th className="n" title="Includes +2×depth return for chimney breasts">{s.useNetWallArea ? 'Net wall m²' : 'Gross wall m²'}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {levels.map((lv) => (
                <React.Fragment key={lv}>
                  <tr className="grp">
                    <td colSpan={8}>
                      {levelLabel(lv)} ({draftRooms.filter((r) => r.level === lv).length} rooms)
                    </td>
                  </tr>
                  {draftRooms
                    .filter((r) => r.level === lv)
                    .map((r) => {
                      const g = roomGeometry(r, s);
                      const hasProj = (r.projections?.length ?? 0) > 0;
                      const isOpen = openOpeningRoomId === r.id;
                      return (
                        <React.Fragment key={r.id}>
                          <tr className={r.areaDiscrepancy ? 'miss' : ''}>
                            <td>
                              <input
                                className={`txt ${r.isUnnamed ? 'miss' : ''}`}
                                value={r.name}
                                onChange={(e) => updateDraftRoom(r.id, { name: e.target.value })}
                              />
                              {(hasProj || r.note) && (
                                <div className="note" style={{ fontSize: 11 }}>
                                  {r.note ||
                                    r.projections?.map((p) => `Chimney ${p.depth}×${p.width}m (+${(2 * p.depth).toFixed(2)}m wall)`).join(', ')}
                                </div>
                              )}
                            </td>
                            <td className="n">
                              <input
                                type="number"
                                step="0.01"
                                className={`dim-in ${r.missingDimOnPlan ? 'miss' : ''}`}
                                value={r.length ?? ''}
                                onChange={(e) => updateDraftRoom(r.id, { length: e.target.value === '' ? null : +e.target.value })}
                              />
                            </td>
                            <td className="n">
                              <input
                                type="number"
                                step="0.01"
                                className={`dim-in ${r.missingDimOnPlan ? 'miss' : ''}`}
                                value={r.width ?? ''}
                                onChange={(e) => updateDraftRoom(r.id, { width: e.target.value === '' ? null : +e.target.value })}
                              />
                            </td>
                            <td className="n">
                              <input
                                type="number"
                                step="0.01"
                                className="dim-in"
                                value={r.height}
                                onChange={(e) => updateDraftRoom(r.id, { height: +e.target.value })}
                              />
                            </td>
                            <td>
                              {(() => {
                                const winH = r.windowHeight ?? s.windowHeight ?? 1.5;
                                const hasPassage = (r.passageWidth || 0) > 0 && (r.passageHeight || 0) > 0;
                                return (
                                  <button
                                    type="button"
                                    className={`btn opening-btn ${isOpen ? 'pri' : ''}`}
                                    onClick={() => setOpenOpeningRoomId(isOpen ? null : r.id)}
                                    title="Click to edit Doors, Window W×H, and Passage W×H"
                                  >
                                    D×{r.doors} · W×{r.windows} ({r.windowWidth}×{winH}m)
                                    {hasPassage ? ` · P ${r.passageWidth}×${r.passageHeight}m` : ''} ▾
                                  </button>
                                );
                              })()}
                            </td>
                            <td className="n">
                              <b>{g.floorArea.toFixed(1)}</b>
                              {r.planArea != null && r.length && r.width && (
                                <div>
                                  <button
                                    type="button"
                                    className="pill"
                                    style={{ border: 0, cursor: 'pointer', marginTop: 2 }}
                                    title="Toggle between Printed Net Area on plan vs Calculated L×W"
                                    onClick={() => updateDraftRoom(r.id, { usePlanArea: !r.usePlanArea })}
                                  >
                                    {r.usePlanArea ? `Plan ${r.planArea}m²` : `L×W ${g.calcArea}m²`}
                                  </button>
                                </div>
                              )}
                            </td>
                            <td className="n">{(s.useNetWallArea ? g.netWallArea : g.grossWallArea).toFixed(1)}</td>
                            <td>
                              <button className="btn" style={{ padding: '4px 8px' }} onClick={() => removeRoom(r.id)} title="Remove room">
                                ×
                              </button>
                            </td>
                          </tr>
                          {isOpen && (
                            <tr className="opening-drawer">
                              <td colSpan={8}>
                                {(() => {
                                  const winH = r.windowHeight ?? s.windowHeight ?? 1.5;
                                  const pW = r.passageWidth ?? 0;
                                  const pH = r.passageHeight ?? 2.1;
                                  const pArea = pW * pH;
                                  return (
                                    <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
                                      <div className="row" style={{ alignItems: 'end', gap: 12 }}>
                                        <div>
                                          <label>Doors (No.)</label>
                                          <input
                                            type="number"
                                            min={0}
                                            style={{ width: 60 }}
                                            value={r.doors}
                                            onChange={(e) => updateDraftRoom(r.id, { doors: +e.target.value })}
                                          />
                                        </div>
                                        <div>
                                          <label>Windows (No.)</label>
                                          <input
                                            type="number"
                                            min={0}
                                            style={{ width: 60 }}
                                            value={r.windows}
                                            onChange={(e) => updateDraftRoom(r.id, { windows: +e.target.value })}
                                          />
                                        </div>
                                        <div>
                                          <label>Window width (m)</label>
                                          <input
                                            type="number"
                                            step="0.1"
                                            style={{ width: 70 }}
                                            value={r.windowWidth}
                                            onChange={(e) => updateDraftRoom(r.id, { windowWidth: +e.target.value })}
                                          />
                                        </div>
                                        <div>
                                          <label>Window height (m)</label>
                                          <input
                                            type="number"
                                            step="0.1"
                                            style={{ width: 70 }}
                                            value={winH}
                                            onChange={(e) => updateDraftRoom(r.id, { windowHeight: +e.target.value })}
                                          />
                                        </div>
                                        <div style={{ borderLeft: '1px solid var(--line)', paddingLeft: 12 }}>
                                          <label>Passage width (m)</label>
                                          <input
                                            type="number"
                                            step="0.1"
                                            min={0}
                                            style={{ width: 70 }}
                                            value={pW}
                                            onChange={(e) =>
                                              updateDraftRoom(r.id, {
                                                passageWidth: +e.target.value,
                                                passageHeight: r.passageHeight ?? 2.1,
                                              })
                                            }
                                          />
                                        </div>
                                        <div>
                                          <label>Passage height (m)</label>
                                          <input
                                            type="number"
                                            step="0.1"
                                            min={0}
                                            style={{ width: 70 }}
                                            value={pH}
                                            onChange={(e) => updateDraftRoom(r.id, { passageHeight: +e.target.value })}
                                          />
                                        </div>
                                        <div className="note" style={{ paddingBottom: 6 }}>
                                          Deduction: {r.doors}×{(s.doorWidth * s.doorHeight).toFixed(2)}m² door + {r.windows}×
                                          {(r.windowWidth * winH).toFixed(2)}m² window
                                          {pArea > 0 ? ` + ${pArea.toFixed(2)}m² passage` : ''} = <b>{g.openingDeduction.toFixed(2)} m²</b>
                                        </div>
                                      </div>
                                      <button type="button" className="btn" onClick={() => setOpenOpeningRoomId(null)}>
                                        Close
                                      </button>
                                    </div>
                                  );
                                })()}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                </React.Fragment>
              ))}
            </tbody>
          </table>
          <div style={{ padding: 10, display: 'flex', gap: 8, justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' }}>
            <div className="row">
              <button className="btn" onClick={() => addRoom('GF')}>
                + Add GF room
              </button>
              <button className="btn" onClick={() => addRoom('1F')}>
                + Add 1F room
              </button>
              <button className="btn" onClick={() => addRoom('2F')}>
                + Add 2F room
              </button>
              <button className="btn" onClick={() => addRoom('B')}>
                + Add basement
              </button>
            </div>
            <span className="muted">
              Total floor area: <b>{totals.floorArea.toFixed(1)} m²</b> · Room internal perimeter: {totals.perimeter.toFixed(1)} m
              {totals.externalWallArea > 0 && (
                <> · External wall area: <b>{totals.externalWallArea.toFixed(1)} m²</b></>
              )}
              {' '}· Doors: {totals.doors} · Windows: {totals.windows} ({totals.windowArea.toFixed(1)} m²)
            </span>
          </div>
        </div>

        <div className="card">
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', gap: 6 }}>
            <div className="tabs2" style={{ margin: 0 }}>
              <button
                type="button"
                className={planViewMode === 'schematic' ? 'on' : ''}
                onClick={() => setPlanViewMode('schematic')}
              >
                Schematic
              </button>
              {(['GF', '1F'] as Level[]).map((lv) => {
                const info = getPlanInfo(project, lv);
                const hasCustomPlan = Boolean(info.url && !info.isDefault);
                return (
                  <button
                    key={lv}
                    type="button"
                    className={planViewMode === lv ? 'on' : ''}
                    onClick={() => setPlanViewMode(lv)}
                    title={`View ${lv} uploaded or survey plan`}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                  >
                    <span>uploaded {lv} {lv === 'GF' ? 'Plan' : 'plan'}</span>
                    {hasCustomPlan && (
                      <span
                        role="button"
                        tabIndex={0}
                        title={`Remove uploaded ${lv} plan`}
                        onClick={(e) => {
                          e.stopPropagation();
                          removePlanForLevel(lv);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            e.stopPropagation();
                            removePlanForLevel(lv);
                          }
                        }}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          width: 17,
                          height: 17,
                          borderRadius: '50%',
                          background: 'rgba(15, 23, 42, 0.12)',
                          color: 'inherit',
                          fontSize: 13,
                          lineHeight: 1,
                          fontWeight: 700,
                        }}
                      >
                        ×
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <div className="row" style={{ gap: 4 }}>
              {planViewMode !== 'schematic' && Boolean(getPlanInfo(project, planViewMode).url) && (
                <button
                  type="button"
                  className="btn"
                  style={{ fontSize: 11, padding: '3px 8px' }}
                  onClick={() => setModalPlanLevel(planViewMode)}
                  title="Expand to full screen modal viewer"
                >
                  ⛶ Fullscreen
                </button>
              )}
              {dirty && <span className="pill">Unsaved edits</span>}
            </div>
          </div>

          {planViewMode === 'schematic' ? (
            <FloorSchematic rooms={schematicRooms} settings={s} />
          ) : (
            <InlinePlanViewer
              plan={getPlanInfo(project, planViewMode)}
              onExpand={() => setModalPlanLevel(planViewMode)}
              onUpload={(file) => uploadPlanForLevel(planViewMode, file)}
              onRemove={() => removePlanForLevel(planViewMode)}
            />
          )}
          <div className="tabs2" style={{ marginTop: 10 }}>
            <button className={s.useNetWallArea ? 'on' : ''} onClick={() => onChange({ ...project, settings: { ...s, useNetWallArea: true } })}>
              Net wall area (deduct D &amp; W)
            </button>
            <button className={!s.useNetWallArea ? 'on' : ''} onClick={() => onChange({ ...project, settings: { ...s, useNetWallArea: false } })}>
              Gross 4-wall area
            </button>
          </div>
          <h3>Door preset (editable)</h3>
          <div className="row">
            <div>
              <label>Door W × H (m) — {(s.doorWidth * s.doorHeight).toFixed(2)} m²</label>
              <input
                type="number"
                step="0.05"
                style={{ width: 64 }}
                value={s.doorWidth}
                onChange={(e) => onChange({ ...project, settings: { ...s, doorWidth: +e.target.value } })}
              />{' '}
              ×{' '}
              <input
                type="number"
                step="0.05"
                style={{ width: 64 }}
                value={s.doorHeight}
                onChange={(e) => onChange({ ...project, settings: { ...s, doorHeight: +e.target.value } })}
              />
            </div>
          </div>
          <h3 style={{ marginTop: 14 }}>Building dimensions &amp; External wall area</h3>
          <div className="row" style={{ gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <div>
              <label style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>
                Building height (exclude roof) (m)
              </label>
              <input
                type="number"
                step="0.1"
                placeholder="e.g. 5.5"
                style={{ width: 110 }}
                value={s.buildingHeightExcludeRoof ?? ''}
                onChange={(e) =>
                  onChange({
                    ...project,
                    settings: {
                      ...s,
                      buildingHeightExcludeRoof: e.target.value === '' ? undefined : Math.max(0, +e.target.value),
                    },
                  })
                }
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>
                External wall perimeter (exclude party wall) (m)
              </label>
              <input
                type="number"
                step="0.5"
                placeholder="20.0"
                style={{ width: 90 }}
                value={s.buildingPerimeter ?? ''}
                onChange={(e) =>
                  onChange({
                    ...project,
                    settings: {
                      ...s,
                      buildingPerimeter: e.target.value === '' ? undefined : Math.max(0, +e.target.value),
                    },
                  })
                }
              />
              <div style={{ display: 'flex', gap: 4, marginTop: 4 }}>
                <button
                  type="button"
                  className="btn"
                  style={{ fontSize: 11, padding: '2px 6px' }}
                  title="Mid-terrace: front + rear exposed walls (11m)"
                  onClick={() => onChange({ ...project, settings: { ...s, buildingPerimeter: 11 } })}
                >
                  Mid-terrace (11m)
                </button>
                <button
                  type="button"
                  className="btn"
                  style={{ fontSize: 11, padding: '2px 6px' }}
                  title="End-terrace: front + rear + flank wall (20m)"
                  onClick={() => onChange({ ...project, settings: { ...s, buildingPerimeter: 20 } })}
                >
                  End-terrace (20m)
                </button>
              </div>
            </div>
            <div style={{ paddingBottom: 2 }}>
              <span
                className="pill"
                style={{
                  fontSize: 13,
                  padding: '6px 12px',
                  background: totals.externalWallArea > 0 ? '#eef4ff' : '#f4f5f7',
                  color: totals.externalWallArea > 0 ? '#1a56db' : '#6b7280',
                  fontWeight: 600,
                  display: 'inline-block',
                }}
              >
                External wall area: {totals.externalWallArea > 0 ? `${totals.externalWallArea.toFixed(1)} m²` : '— (enter height)'}
              </span>
            </div>
          </div>
          <p className="note" style={{ marginTop: 6, fontSize: 12 }}>
            External wall area is calculated as: (Building height × External wall perimeter (exclude party wall)) + 15.1 m² (standard 45° terrace pitch roof gable).
          </p>
          <p className="note" style={{ marginTop: 8 }}>
            Click <b>Openings (D / W / P)</b> on any room row to edit its Doors, Window width &amp; height, and Passage width &amp; height. Chimney breast callouts deduct floor area and add 2×depth to wall perimeter.
          </p>
        </div>
      </div>

      <div className="actions">
        <button
          className={`btn ${dirty ? 'pri' : ''}`}
          onClick={() => saveDimensionsAndRefreshSchematic()}
          title="Save all room dimensions and refresh the Floor Plan Schematic"
        >
          {dirty ? 'Save & update schematic *' : 'Save & update schematic'}
        </button>
        <button
          className="btn pri"
          onClick={() => {
            saveDimensionsAndRefreshSchematic();
            onNext();
          }}
        >
          Save &amp; continue to Specification
        </button>
      </div>

      {modalPlanLevel && (
        <FloorPlanModal
          initialLevel={modalPlanLevel}
          project={project}
          onClose={() => setModalPlanLevel(null)}
          onRemove={(lv) => removePlanForLevel(lv)}
        />
      )}
    </>
  );
}

function InlinePlanViewer({
  plan,
  onExpand,
  onUpload,
  onRemove,
}: {
  plan: PlanInfo;
  onExpand: () => void;
  onUpload?: (file: File) => void;
  onRemove?: () => void;
}) {
  if (!plan.url) {
    return (
      <div
        style={{
          background: '#0f172a',
          borderRadius: 6,
          padding: '36px 16px',
          textAlign: 'center',
          color: '#94a3b8',
          border: '1px dashed #334155',
        }}
      >
        <div style={{ fontSize: 26, marginBottom: 8 }}>📄</div>
        <p style={{ margin: '0 0 6px', fontSize: 13, fontWeight: 600, color: '#e2e8f0' }}>
          No floor plan uploaded for {plan.level} yet
        </p>
        <p style={{ margin: '0 0 16px', fontSize: 11.5, color: '#94a3b8', maxWidth: 280, marginInline: 'auto' }}>
          Upload a PDF or image floor plan to inspect it side-by-side with your room measurements.
        </p>
        <label className="btn pri" style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
          Upload {plan.level} plan (PDF / Image)
          <input
            type="file"
            accept="image/*,application/pdf"
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onUpload?.(file);
              e.currentTarget.value = '';
            }}
          />
        </label>
      </div>
    );
  }

  return (
    <div style={{ background: '#0f172a', borderRadius: 6, padding: 8, textAlign: 'center' }}>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, padding: '0 4px', gap: 6 }}>
        <span style={{ fontSize: 11, color: '#93c5fd', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 220 }}>
          {plan.isDefault ? '🏛 Survey plan' : '📄 Uploaded'}: {plan.name}
        </span>
        <div className="row" style={{ gap: 6 }}>
          <a
            href={plan.url}
            target="_blank"
            rel="noopener noreferrer"
            className="btn"
            style={{ fontSize: 11, padding: '2px 8px', textDecoration: 'none', color: 'inherit' }}
            title="Open plan in new tab"
          >
            Open in new tab ↗
          </a>
          <button
            type="button"
            className="btn pri"
            style={{ fontSize: 11, padding: '2px 8px' }}
            onClick={onExpand}
          >
            ⛶ Expand
          </button>
          {!plan.isDefault && onRemove && (
            <button
              type="button"
              className="btn"
              style={{
                fontSize: 13,
                padding: '2px 8px',
                lineHeight: 1.1,
                fontWeight: 700,
                background: '#fee2e2',
                color: '#b91c1c',
                borderColor: '#fca5a5',
              }}
              onClick={onRemove}
              title={`Remove uploaded ${plan.level} plan`}
            >
              ×
            </button>
          )}
        </div>
      </div>
      <div
        style={{
          height: 280,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
          borderRadius: 4,
          background: '#162235',
          cursor: 'pointer',
        }}
        onClick={onExpand}
        title="Click to view full size"
      >
        {plan.isPdf ? (
          <iframe
            src={plan.url}
            title={plan.name}
            style={{ width: '100%', height: '100%', border: 'none', pointerEvents: 'none' }}
          />
        ) : (
          <img
            src={plan.url}
            alt={plan.name}
            style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}
          />
        )}
      </div>
      <div style={{ marginTop: 6, fontSize: 11, color: '#94a3b8' }}>
        Click image or <b>Expand</b> to zoom &amp; inspect room labels &amp; written spans.
      </div>
    </div>
  );
}

function FloorPlanModal({
  initialLevel,
  project,
  onClose,
  onRemove,
}: {
  initialLevel: Level;
  project: Project;
  onClose: () => void;
  onRemove?: (level: Level) => void;
}) {
  const [level, setLevel] = useState<Level>(initialLevel);
  const [zoom, setZoom] = useState(1);
  const plan = getPlanInfo(project, level);

  const zoomIn = () => setZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)));
  const zoomOut = () => setZoom((z) => Math.max(0.5, +(z - 0.25).toFixed(2)));
  const resetZoom = () => setZoom(1);

  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="card modal modal-plan" onClick={(e) => e.stopPropagation()}>
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, borderBottom: '1px solid var(--line)', paddingBottom: 10, flexWrap: 'wrap', gap: 8 }}>
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <h3 style={{ margin: 0 }}>Floor Plan Viewer</h3>
            <div className="tabs2" style={{ margin: 0 }}>
              <button
                type="button"
                className={level === 'GF' ? 'on' : ''}
                onClick={() => {
                  setLevel('GF');
                  setZoom(1);
                }}
              >
                Ground Floor (GF)
              </button>
              <button
                type="button"
                className={level === '1F' ? 'on' : ''}
                onClick={() => {
                  setLevel('1F');
                  setZoom(1);
                }}
              >
                First Floor (1F)
              </button>
            </div>
            <span
              className="pill"
              style={{
                fontSize: 11,
                background: plan.isDefault ? '#f1f5f9' : '#e0f2fe',
                color: plan.isDefault ? '#475569' : '#0369a1',
              }}
            >
              {plan.isDefault ? 'Survey plan' : 'Uploaded file'}: {plan.name}
            </span>
          </div>
          <div className="row" style={{ gap: 6 }}>
            {Boolean(plan.url) && !plan.isPdf && (
              <>
                <button type="button" className="btn" onClick={zoomOut} title="Zoom out" style={{ padding: '4px 10px' }}>
                  −
                </button>
                <button type="button" className="btn" onClick={resetZoom} style={{ padding: '4px 10px' }}>
                  {Math.round(zoom * 100)}%
                </button>
                <button type="button" className="btn" onClick={zoomIn} title="Zoom in" style={{ padding: '4px 10px' }}>
                  +
                </button>
              </>
            )}
            {Boolean(plan.url) && (
              <a
                href={plan.url}
                target="_blank"
                rel="noopener noreferrer"
                className="btn"
                style={{ textDecoration: 'none', color: 'inherit' }}
                title="Open plan in full browser window"
              >
                Open in new tab ↗
              </a>
            )}
            {Boolean(plan.url) && !plan.isDefault && onRemove && (
              <button
                type="button"
                className="btn"
                style={{
                  background: '#fee2e2',
                  color: '#b91c1c',
                  borderColor: '#fca5a5',
                }}
                onClick={() => onRemove(level)}
                title={`Remove uploaded ${level} plan`}
              >
                × Remove plan
              </button>
            )}
            <button type="button" className="btn pri" onClick={onClose}>
              ✕ Close
            </button>
          </div>
        </div>

        <div
          style={{
            flex: 1,
            minHeight: 450,
            maxHeight: '74vh',
            overflow: 'auto',
            background: '#0f172a',
            borderRadius: 6,
            padding: 12,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {!plan.url ? (
            <div style={{ padding: 40, textAlign: 'center', color: '#94a3b8' }}>
              <div style={{ fontSize: 32, marginBottom: 10 }}>📄</div>
              <p style={{ fontSize: 15, fontWeight: 600, color: '#e2e8f0', margin: '0 0 8px' }}>
                No floor plan uploaded for {level} yet
              </p>
              <p style={{ fontSize: 13, color: '#94a3b8', margin: 0 }}>
                Upload a plan file in the Measurement tab to inspect it here.
              </p>
            </div>
          ) : plan.isPdf ? (
            <iframe
              src={plan.url}
              title={plan.name}
              style={{ width: '100%', height: '70vh', border: 'none', borderRadius: 4, background: '#fff' }}
            />
          ) : (
            <img
              src={plan.url}
              alt={plan.name}
              style={{
                transform: `scale(${zoom})`,
                transformOrigin: 'center center',
                transition: 'transform 0.15s ease',
                maxWidth: '100%',
                maxHeight: '100%',
                objectFit: 'contain',
                borderRadius: 4,
                boxShadow: '0 4px 14px rgba(0,0,0,0.4)',
              }}
            />
          )}
        </div>

        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginTop: 10 }}>
          <span className="note">
            Tip: You can keep this plan open in a new tab ↗ on a second monitor while editing room lengths &amp; widths.
          </span>
          <button type="button" className="btn" onClick={onClose}>
            Back to Measurement table
          </button>
        </div>
      </div>
    </div>
  );
}

function FloorSchematic({ rooms, settings }: { rooms: Room[]; settings: Project['settings'] }) {
  const [lv, setLv] = useState<Level>('GF');
  const levels = [...new Set(rooms.map((r) => r.level))].sort((a, b) => (LEVEL_RANK[a] ?? 99) - (LEVEL_RANK[b] ?? 99));
  const activeLv = levels.includes(lv) ? lv : levels[0];
  const list = rooms.filter((r) => r.level === activeLv);

  return (
    <div>
      <div className="tabs2" style={{ marginBottom: 8 }}>
        {levels.map((l) => (
          <button key={l} className={l === activeLv ? 'on' : ''} onClick={() => setLv(l)}>
            {l} Plan ({rooms.filter((r) => r.level === l).length})
          </button>
        ))}
      </div>
      <div className="schematic-grid">
        {list.map((r) => {
          const g = roomGeometry(r, settings);
          return (
            <div
              key={r.id}
              className="schematic-box"
              style={{
                border: r.missingDimOnPlan ? '1.5px dashed #f59e0b' : '1.5px solid #5a78a6',
              }}
            >
              <div className="schematic-title">{r.name}</div>
              <div style={{ color: '#9fb3d1' }}>
                {r.length ?? '?'}m × {r.width ?? '?'}m · <span style={{ color: '#93c5fd' }}>H {r.height}m</span>
              </div>
              <div style={{ color: '#9fb3d1' }}>
                Flr <b>{g.floorArea.toFixed(1)}m²</b> · Wall {(settings.useNetWallArea ? g.netWallArea : g.grossWallArea).toFixed(1)}m²
              </div>
              {r.projections?.map((p, idx) => (
                <div key={idx} style={{ color: '#fdba74', fontSize: 10 }}>
                  ▮ Chimney {p.depth}×{p.width}m
                </div>
              ))}
              <div style={{ marginTop: 4, display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                <span style={{ background: '#174e36', color: '#6ee7b7', padding: '1px 5px', borderRadius: 3 }}>D×{r.doors}</span>
                <span style={{ background: '#163e6c', color: '#7dd3fc', padding: '1px 5px', borderRadius: 3 }}>
                  W×{r.windows} ({((r.windows || 0) * (r.windowWidth || 1.2) * (r.windowHeight ?? settings.windowHeight ?? 1.5)).toFixed(1)}m²)
                </span>
                {(r.passageWidth || 0) > 0 && (r.passageHeight || 0) > 0 && (
                  <span style={{ background: '#4c1d95', color: '#ddd6fe', padding: '1px 5px', borderRadius: 3 }}>
                    P {((r.passageWidth || 0) * (r.passageHeight || 0)).toFixed(1)}m²
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ==================== STEP 2: SPECIFICATION ==================== */
function SpecificationView({
  project: rawProject,
  catalog,
  onChange,
  onNext,
}: {
  project: Project;
  catalog: Catalog;
  onChange: (p: Project) => void;
  onNext: (p: Project) => void;
}) {
  const project = useMemo(() => normalizeLoadedRooms(rawProject), [rawProject]);
  const spec = useMemo(() => syncSpec(project, catalog), [project, catalog]);
  const [sel, setSel] = useState<string>('WH'); // 'WH' or room.id
  const { rooms } = project.takeoff;

  const commit = (nextSpec: typeof spec) => onChange({ ...project, spec: nextSpec });

  const lines = sel === 'WH' ? spec.wholeHouse : spec.rooms[sel] ?? [];
  const setLines = (next: SpecLine[]) => {
    if (sel === 'WH') commit({ ...spec, wholeHouse: next });
    else commit({ ...spec, rooms: { ...spec.rooms, [sel]: next } });
  };

  const updateLine = (idx: number, fn: (l: SpecLine) => SpecLine) => setLines(lines.map((l, i) => (i === idx ? fn(l) : l)));

  const addLightingRow = () => {
    const room = rooms.find((r) => r.id === sel);
    if (!room) return;
    const opts = catalog.roomTemplates[room.type].Lighting;
    const id = opts[1] ?? opts[0];
    const it = itemById(catalog, id)!;
    const lastLightIdx = lines.map((l) => l.group).lastIndexOf('Lighting');
    const row: SpecLine = {
      key: 'light-' + Math.random().toString(36).slice(2, 6),
      group: 'Lighting',
      element: 'Lighting',
      options: opts,
      itemId: id,
      label: 'Lighting',
      unit: 'No.',
      qty: 1,
      material: it.material,
      labour: it.labour,
      on: true,
    };
    const copy = [...lines];
    copy.splice(lastLightIdx + 1, 0, row);
    setLines(copy);
  };

  const addCustomLine = () =>
    setLines([
      ...lines,
      { key: 'custom-' + Math.random().toString(36).slice(2, 6), group: 'Others', label: 'Other item', unit: 'No.', qty: 1, material: 0, labour: 0, on: true },
    ]);

  const sumLines = (arr: SpecLine[]) => arr.reduce((t, l) => t + (l.on ? l.qty * (l.material + l.labour) : 0), 0);
  const grandSpec = sumLines(spec.wholeHouse) + rooms.reduce((t, r) => t + sumLines(spec.rooms[r.id] ?? []), 0);
  const levels = [...new Set(rooms.map((r) => r.level))].sort((a, b) => (LEVEL_RANK[a] ?? 99) - (LEVEL_RANK[b] ?? 99));
  const activeRoom = rooms.find((r) => r.id === sel);

  let lastGroup = '';

  return (
    <>
      <h2>Specification</h2>
      <p className="sub">Select a room on the left, tick what is being done and adjust quantities. Unit costs are standard presets (excl. VAT) that you can overwrite.</p>

      <div className="spec-layout">
        <aside className="card side">
          <button className={sel === 'WH' ? 'on' : ''} onClick={() => setSel('WH')}>
            <span>General / whole house</span>
            <span>{gbp(sumLines(spec.wholeHouse))}</span>
          </button>
          {levels.map((lv) => (
            <React.Fragment key={lv}>
              <h4>{levelLabel(lv)}</h4>
              {rooms
                .filter((r) => r.level === lv)
                .map((r) => (
                  <button key={r.id} className={sel === r.id ? 'on' : ''} onClick={() => setSel(r.id)}>
                    <span>{r.name}</span>
                    <span>{gbp(sumLines(spec.rooms[r.id] ?? []))}</span>
                  </button>
                ))}
            </React.Fragment>
          ))}
          <div className="total">
            <span>Total excl. VAT</span>
            <span>{gbp(grandSpec)}</span>
          </div>
        </aside>

        <div className="card table-card" style={{ padding: 0, overflowX: 'auto' }}>
          <div className="phead">
            <h3>{sel === 'WH' ? 'General / whole house' : activeRoom?.name}</h3>
            <span className="muted">All unit prices exclude VAT</span>
          </div>
          <table className="sp">
            <thead>
              <tr>
                <th />
                <th>Item</th>
                <th className="n">Qty</th>
                <th>Unit</th>
                <th className="n">Unit cost £</th>
                <th className="n">Total</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => {
                const showGrp = l.group !== lastGroup;
                lastGroup = String(l.group);
                const nextDiff = lines[i + 1]?.group !== l.group;
                const uc = Math.round((l.material + l.labour) * 100) / 100;
                return (
                  <React.Fragment key={l.key}>
                    {showGrp && (
                      <tr className="grp">
                        <td colSpan={6}>{l.group}</td>
                      </tr>
                    )}
                    <tr className={l.on ? '' : 'off'}>
                      <td>
                        <input type="checkbox" checked={l.on} onChange={(e) => updateLine(i, (x) => ({ ...x, on: e.target.checked }))} />
                      </td>
                      <td>
                        {l.options?.length ? (
                          <div className="spec-item-cell">
                            <span className="spec-el-label">{l.label}</span>
                            <select className="spec-select" value={l.itemId} onChange={(e) => updateLine(i, (x) => selectLineOption(x, e.target.value, catalog))}>
                              {l.options.map((id) => {
                                const it = itemById(catalog, id);
                                return (
                                  <option key={id} value={id}>
                                    {it ? it.name : id}
                                  </option>
                                );
                              })}
                            </select>
                            {l.customDesc && (
                              <span className="muted" style={{ fontSize: 11, marginLeft: 6 }} title="Description override from Bill of Quantities">
                                ({l.customDesc})
                              </span>
                            )}
                          </div>
                        ) : l.group === 'Custom' || l.group === 'Others' || l.key.startsWith('custom-') ? (
                          <input className="txt" value={l.label} onChange={(e) => updateLine(i, (x) => ({ ...x, label: e.target.value }))} />
                        ) : (
                          l.label
                        )}
                      </td>
                      <td className="n">
                        <input
                          type="number"
                          step="any"
                          value={l.qty}
                          onChange={(e) => updateLine(i, (x) => ({ ...x, qty: +e.target.value, qtyAuto: undefined, qtyEdited: true, on: true }))}
                        />
                      </td>
                      <td>
                        {l.group === 'Custom' || l.key.startsWith('custom-') ? (
                          <input style={{ width: 54 }} value={l.unit} onChange={(e) => updateLine(i, (x) => ({ ...x, unit: e.target.value }))} />
                        ) : (
                          l.unit
                        )}
                      </td>
                      <td className="n">
                        <input
                          type="number"
                          step="any"
                          className={l.costEdited ? 'miss' : ''}
                          value={uc}
                          onChange={(e) => updateLine(i, (x) => setLineTotalUnitCost(x, +e.target.value))}
                        />
                      </td>
                      <td className="n">{l.on ? gbp(l.qty * uc) : '–'}</td>
                    </tr>
                    {nextDiff && l.group === 'Lighting' && (
                      <tr>
                        <td />
                        <td colSpan={5}>
                          <button className="btn" onClick={addLightingRow}>
                            + Add another light type
                          </button>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
          <div className="addrow">
            <button onClick={addCustomLine}>+ Add item under Others (description, unit, qty, cost)</button>
          </div>
        </div>
      </div>

      <div className="actions">
        <button className="btn pri" onClick={() => onNext({ ...project, spec })}>
          Generate Bill of Quantities
        </button>
      </div>
    </>
  );
}

/* ==================== STEP 3: BILL OF QUANTITIES ==================== */
function BoqView({
  project,
  catalog,
  libState,
  onChange,
  onNext,
  isSharedMode,
  canSaveShared,
  shareSaving,
  shareRecord,
  authorName,
  onAuthorNameChange,
  onSwitchVersion,
  onSaveShared,
  onSharePublished,
}: {
  project: Project;
  catalog: Catalog;
  libState: UserLibraryState;
  onChange: (p: Project) => void;
  onNext?: () => void;
  isSharedMode?: boolean;
  canSaveShared?: boolean;
  shareSaving?: boolean;
  shareRecord?: SharedProjectRecord | null;
  authorName?: string;
  onAuthorNameChange?: (name: string) => void;
  onSwitchVersion?: (version?: number) => void;
  onSaveShared?: (
    overrideProject?: Project,
    opts?: { forceOverwrite?: boolean; saveAsNewVersion?: boolean; note?: string; savedBy?: string },
  ) => Promise<SharedProjectRecord | undefined>;
  onSharePublished?: (rec: SharedProjectRecord) => void;
}) {
  const lines = useMemo(() => project.boq ?? generateBoq(project, catalog), [project, catalog]);
  const s = project.settings;
  const totals = useMemo(() => computeBoqTotals(lines, s), [lines, s]);
  const roomTotalsMap = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of totals.rooms) {
      m.set(`${r.section}:::${r.room}`, r.total);
    }
    return m;
  }, [totals.rooms]);

  const [savedTime, setSavedTime] = useState<string>('');
  const [shareModalOpen, setShareModalOpen] = useState<boolean>(false);

  const setLines = (next: BoqLine[]) => {
    const nextSpec = syncSpecFromBoq(project, next, catalog);
    onChange({ ...project, boq: next, spec: nextSpec });
  };
  const editLine = (idx: number, patch: Partial<BoqLine>) => setLines(lines.map((l, i) => (i === idx ? { ...l, ...patch, edited: true } : l)));
  const removeLine = (idx: number) => setLines(lines.filter((_, i) => i !== idx));
  const addLine = () =>
    setLines([
      ...lines,
      {
        id: 'manual:' + Math.random().toString(36).slice(2, 7),
        section: 'General / Whole house',
        room: 'Custom',
        category: 'Custom',
        description: 'Additional item',
        qty: 1,
        unit: 'No.',
        materialRate: 0,
        labourRate: 0,
        edited: true,
      },
    ]);

  const handleSave = async () => {
    const nextSpec = syncSpecFromBoq(project, lines, catalog);
    const nextProject = { ...project, boq: lines, spec: nextSpec };
    onChange(nextProject);
    if (isSharedMode && canSaveShared && onSaveShared) {
      const updated = await onSaveShared(nextProject);
      if (updated) {
        setSavedTime(new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
      }
      return;
    }
    setSavedTime(new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  };

  const rebuildFromSpec = () => onChange({ ...project, boq: generateBoq({ ...project, boq: [] }, catalog) });

  let lastSec = '';

  return (
    <>
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
        <div>
          <h2>Bill of Quantities</h2>
          <p className="sub" style={{ margin: 0 }}>
            All prices exclude VAT. Every cell is editable.
          </p>
        </div>
        <div className="row">
          <button
            className="btn pri"
            disabled={shareSaving || (isSharedMode && !canSaveShared)}
            onClick={handleSave}
            title={isSharedMode ? 'Save BoQ changes to shared cloud webpage' : 'Save changes and update Specification'}
          >
            {shareSaving ? 'Saving…' : savedTime ? `✓ Saved (${savedTime})` : 'Save changes'}
          </button>
          <button className="btn" onClick={rebuildFromSpec} title="Reset manual overrides from Specification">
            Sync from Specification
          </button>
          <button
            className="btn"
            onClick={() => setShareModalOpen(true)}
            title="Save a versioned snapshot (V1, V2, V3…) and share an editable or view-only webpage link"
          >
            {project.shareId
              ? `💾 Save V${(shareRecord?.version ?? project.shareVersion ?? 1) + 1} & Share`
              : '🔗 Save V1 & Share'}
          </button>
          <button className="btn" onClick={() => exportBoqXlsx(project, lines, totals)}>
            Download XLSX
          </button>
          <button className="btn" onClick={() => exportBoqCsv(project, lines, totals)}>
            Download CSV
          </button>
          <button className="btn" onClick={() => exportBoqPdf(project, lines, totals)}>
            Download PDF
          </button>
        </div>
      </div>

      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table>
          <thead>
            <tr>
              <th>Room</th>
              <th>Category</th>
              <th>Description</th>
              <th className="n">Qty</th>
              <th>Unit</th>
              <th className="n">Rate £</th>
              <th className="n">Total</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => {
              const showSec = l.section !== lastSec;
              lastSec = l.section;
              const rate = Math.round((l.materialRate + l.labourRate) * 100) / 100;
              const lineTot = l.qty * rate;
              const next = lines[i + 1];
              const isLastInRoom = !next || next.room !== l.room || next.section !== l.section;
              const roomTot = roomTotalsMap.get(`${l.section}:::${l.room}`) ?? lineTot;
              return (
                <React.Fragment key={l.id}>
                  {showSec && (
                    <tr className="grp">
                      <td colSpan={8}>{l.section}</td>
                    </tr>
                  )}
                  <tr>
                    <td>
                      <input style={{ width: 140 }} value={l.room} onChange={(e) => editLine(i, { room: e.target.value })} />
                    </td>
                    <td className="muted">{l.category}</td>
                    <td>
                      <input className={`txt ${l.edited ? 'miss' : ''}`} value={l.description} onChange={(e) => editLine(i, { description: e.target.value })} />
                    </td>
                    <td className="n">
                      <input type="number" step="any" className={l.edited ? 'miss' : ''} value={l.qty} onChange={(e) => editLine(i, { qty: +e.target.value })} />
                    </td>
                    <td>
                      <input style={{ width: 48 }} value={l.unit} onChange={(e) => editLine(i, { unit: e.target.value })} />
                    </td>
                    <td className="n">
                      <input
                        type="number"
                        step="any"
                        className={l.edited ? 'miss' : ''}
                        value={rate}
                        onChange={(e) => {
                          const newRate = +e.target.value;
                          const s = splitCost(newRate, l.materialRate, l.labourRate);
                          editLine(i, { materialRate: s.material, labourRate: s.labour });
                        }}
                      />
                    </td>
                    <td className="n">
                      <b>{gbp(lineTot)}</b>
                    </td>
                    <td>
                      <button className="btn" onClick={() => removeLine(i)}>
                        ×
                      </button>
                    </td>
                  </tr>
                  {isLastInRoom && (
                    <tr className="room-subtot">
                      <td colSpan={6} className="lbl">
                        {l.room} subtotal:
                      </td>
                      <td className="n val">
                        <b>{gbp(roomTot)}</b>
                      </td>
                      <td />
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      <button className="btn" onClick={addLine}>
        + Add line
      </button>

      <div className="two" style={{ marginTop: 16, alignItems: 'start' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, width: '100%' }}>
          <div className="card">
            <h3>Room subtotals (excl. VAT)</h3>
            <table>
              <thead>
                <tr>
                  <th>Room</th>
                  <th>Level / Section</th>
                  <th className="n">Subtotal</th>
                </tr>
              </thead>
              <tbody>
                {totals.rooms.map((rm) => (
                  <tr key={`${rm.section}:::${rm.room}`}>
                    <td>
                      <b>{rm.room}</b>
                    </td>
                    <td className="muted">{rm.section}</td>
                    <td className="n">
                      <b>{gbp(rm.total)}</b>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="card">
            <h3>Section subtotals (excl. VAT)</h3>
            <table>
              <thead>
                <tr>
                  <th>Section</th>
                  <th className="n">Subtotal</th>
                </tr>
              </thead>
              <tbody>
                {totals.sections.map((sec) => (
                  <tr key={sec.section}>
                    <td>{sec.section}</td>
                    <td className="n">
                      <b>{gbp(sec.total)}</b>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card tot" style={{ width: '100%' }}>
          <div className="tot-net">
            <span>Net construction cost (excl. VAT)</span>
            <b>{gbp(totals.net)}</b>
          </div>
          <div className="tot-contingency">
            <span>
              Contingency{' '}
              <input
                type="number"
                style={{ width: 58 }}
                value={s.contingencyPercent}
                onChange={(e) => onChange({ ...project, settings: { ...s, contingencyPercent: +e.target.value } })}
              />{' '}
              %
            </span>
            <span>{gbp(totals.contingency)}</span>
          </div>
          <div>
            <span>Total excluding VAT</span>
            <b>{gbp(totals.exVat)}</b>
          </div>
          <div>
            <span>
              <label style={{ display: 'inline', color: 'var(--text)' }}>
                <input type="checkbox" checked={s.vatEnabled} onChange={(e) => onChange({ ...project, settings: { ...s, vatEnabled: e.target.checked } })} /> Add VAT (
                {s.vatPercent}%)
              </label>
            </span>
            <span>{s.vatEnabled ? gbp(totals.vat) : '–'}</span>
          </div>
          <div className="big tot-grand">
            <span>Estimated grand total {s.vatEnabled ? '(incl. VAT)' : '(excl. VAT)'}</span>
            <span>{gbp(totals.grand)}</span>
          </div>
          {onNext && (
            <div className="actions" style={{ marginTop: 14 }}>
              <button className="btn pri" onClick={onNext}>
                Continue to Material Schedule →
              </button>
            </div>
          )}
        </div>
      </div>

      {shareModalOpen && (
        <ShareProjectModal
          project={project}
          lines={lines}
          catalog={catalog}
          libState={libState}
          shareRecord={shareRecord}
          isSharedMode={isSharedMode}
          canEditShared={canSaveShared}
          authorName={authorName}
          onAuthorNameChange={onAuthorNameChange}
          onSwitchVersion={onSwitchVersion}
          onClose={() => setShareModalOpen(false)}
          onPublished={(rec) => {
            onChange(rec.project);
            onSharePublished?.(rec);
          }}
        />
      )}
    </>
  );
}

function ShareProjectModal({
  project,
  lines,
  catalog,
  libState,
  shareRecord,
  isSharedMode,
  canEditShared,
  authorName,
  activePin,
  onAuthorNameChange,
  onClose,
  onPublished,
  onSwitchVersion,
}: {
  project: Project;
  lines: BoqLine[];
  catalog: Catalog;
  libState: UserLibraryState;
  shareRecord?: SharedProjectRecord | null;
  isSharedMode?: boolean;
  canEditShared?: boolean;
  authorName?: string;
  activePin?: string;
  onAuthorNameChange?: (name: string) => void;
  onClose: () => void;
  onPublished: (rec: SharedProjectRecord) => void;
  onSwitchVersion?: (version?: number) => void;
}) {
  const existingShareId = project.shareId;
  const isOwner = !existingShareId || Boolean(getShareOwnerToken(existingShareId));
  const canCollaboratorSave = Boolean(existingShareId && isSharedMode && canEditShared && !isOwner);
  const canSaveToCloud = isOwner || canCollaboratorSave;

  const [accessMode, setAccessMode] = useState<ShareAccessMode>(project.shareAccess ?? 'edit');
  const [pin, setPin] = useState<string>('');
  const [keepExistingPin, setKeepExistingPin] = useState<boolean>(Boolean(existingShareId));
  const [nameInput, setNameInput] = useState<string>(() => getSavedAuthorName(authorName));
  const [noteInput, setNoteInput] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [conflictMode, setConflictMode] = useState<{ saveAsNewVersion: boolean } | null>(null);
  const [copiedKind, setCopiedKind] = useState<'latest' | 'locked' | null>(null);
  const [publishedRecord, setPublishedRecord] = useState<SharedProjectRecord | null>(null);

  const activeRecord = publishedRecord ?? shareRecord ?? null;
  const activeShareId = activeRecord?.shareId || existingShareId;
  const currentVersion = activeRecord?.version ?? project.shareVersion ?? (activeShareId ? 1 : 0);
  const latestVersion = activeRecord?.latestVersion ?? currentVersion;
  const nextVersion = activeShareId ? latestVersion + 1 : 1;
  const versions = activeRecord?.versions ?? [];
  const latestShareUrl = activeShareId ? buildShareUrl(activeShareId) : '';
  const lockedShareUrl = activeShareId && currentVersion > 0 ? buildShareUrl(activeShareId, undefined, '/', currentVersion) : '';
  const planCount = project.planFiles?.filter((p) => p.url).length ?? 0;

  const handleSave = async (asNewVersion: boolean, forceOverwrite = false) => {
    setBusy(true);
    setError(null);
    setConflictMode(null);
    setCopiedKind(null);
    try {
      const cleanName = nameInput.trim();
      if (cleanName) onAuthorNameChange?.(cleanName);
      const nextSpec = syncSpecFromBoq(project, lines, catalog);
      const snapshot: Project = { ...project, boq: lines, spec: nextSpec };
      const expectedUpdatedAt = forceOverwrite ? undefined : (activeRecord?.updatedAt ?? project.shareUpdatedAt);

      let rec: SharedProjectRecord;
      if (isOwner) {
        rec = await publishSharedProject(snapshot, {
          shareId: existingShareId,
          accessMode,
          pin: pin.trim() ? pin.trim() : undefined,
          keepExistingPin: Boolean(existingShareId && keepExistingPin && !pin.trim()),
          libraryState: libState,
          expectedUpdatedAt,
          saveAsNewVersion: existingShareId ? asNewVersion : true,
          savedBy: cleanName || 'Project Owner',
          note: noteInput.trim() || undefined,
        });
      } else if (existingShareId) {
        rec = await saveSharedProjectEdit(snapshot, {
          shareId: existingShareId,
          pin: activePin || undefined,
          libraryState: libState,
          expectedUpdatedAt,
          saveAsNewVersion: asNewVersion,
          savedBy: cleanName || 'Collaborator',
          note: noteInput.trim() || undefined,
        });
      } else {
        throw new Error('Cannot save without an active shared project ID.');
      }

      setPublishedRecord(rec);
      setNoteInput('');
      onPublished(rec);
    } catch (err) {
      if (err instanceof ShareApiError && err.code === 'CONFLICT') {
        setConflictMode({ saveAsNewVersion: asNewVersion });
      }
      setError(err instanceof Error ? err.message : 'Failed to publish project share link.');
    } finally {
      setBusy(false);
    }
  };

  const handleCopyUrl = async (url: string, kind: 'latest' | 'locked') => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedKind(kind);
      setTimeout(() => setCopiedKind(null), 2000);
    } catch {
      setError('Could not copy automatically — please copy the URL from the box below.');
    }
  };

  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="share-modal-title" onClick={onClose}>
      <div className="card modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 580, width: '94vw', maxHeight: '90vh', overflowY: 'auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <h3 id="share-modal-title" style={{ margin: 0 }}>
            {activeShareId ? `Share & Version History (V${currentVersion})` : 'Save V1 & Share to Cloud'}
          </h3>
          <button className="btn" onClick={onClose} aria-label="Close share dialog">
            ✕
          </button>
        </div>
        <p className="sub" style={{ marginBottom: 14 }}>
          Stored on Public Vercel Blob ({project.takeoff.rooms.length} room(s), {lines.length} BoQ line(s), {planCount} uploaded floor plan(s)).
        </p>

        {canSaveToCloud && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 14 }}>
            <div>
              <label style={{ display: 'block', marginBottom: 4 }}>Your name (for V{nextVersion})</label>
              <input
                type="text"
                placeholder={isOwner ? 'e.g. Alan' : 'e.g. Dave (Contractor)'}
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                style={{ width: '100%' }}
              />
            </div>
            <div>
              <label style={{ display: 'block', marginBottom: 4 }}>Version note (optional)</label>
              <input
                type="text"
                placeholder="e.g. Updated kitchen tiling"
                value={noteInput}
                onChange={(e) => setNoteInput(e.target.value)}
                style={{ width: '100%' }}
              />
            </div>
          </div>
        )}

        {isOwner ? (
          <>
            <label style={{ display: 'block', marginBottom: 6 }}>Collaborator permissions</label>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
              <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontWeight: 400, cursor: 'pointer' }}>
                <input type="radio" name="share-access" checked={accessMode === 'edit'} onChange={() => setAccessMode('edit')} />
                <span>
                  <b>Anyone with the link can view, edit &amp; save new versions</b>
                  <span className="note" style={{ display: 'block' }}>
                    Collaborators can inspect floor plans and edit Measurement, Specification, and BoQ without creating an account.
                  </span>
                </span>
              </label>
              <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontWeight: 400, cursor: 'pointer' }}>
                <input type="radio" name="share-access" checked={accessMode === 'view'} onChange={() => setAccessMode('view')} />
                <span>
                  <b>View-only link (visitors can save their own copy)</b>
                  <span className="note" style={{ display: 'block' }}>
                    Visitors can view floor plans, export XLSX/CSV/PDF, and save a personal copy without changing your cloud link.
                  </span>
                </span>
              </label>
            </div>

            <div style={{ marginBottom: 14 }}>
              <label style={{ display: 'block', marginBottom: 4 }}>
                View &amp; Access PIN (2nd user must enter PIN before viewing plans or costs)
              </label>
              <input
                type="text"
                placeholder={existingShareId && keepExistingPin ? 'Leave blank to keep current PIN' : 'e.g. 4820 (optional)'}
                value={pin}
                onChange={(e) => {
                  setPin(e.target.value);
                  if (e.target.value.trim()) setKeepExistingPin(false);
                }}
                style={{ width: '100%', maxWidth: 280 }}
              />
              {existingShareId && !pin.trim() && (
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, fontWeight: 400, fontSize: 13 }}>
                  <input type="checkbox" checked={keepExistingPin} onChange={(e) => setKeepExistingPin(e.target.checked)} />
                  Keep existing PIN (untick and save to remove PIN gate)
                </label>
              )}
            </div>
          </>
        ) : !canCollaboratorSave ? (
          <p className="note" style={{ marginBottom: 12 }}>
            This link is view-only, or you are not the original creator. You can still inspect versions and copy links below.
          </p>
        ) : null}

        {canSaveToCloud && (
          <div className="row" style={{ gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
            <button className="btn pri" disabled={busy} onClick={() => handleSave(true)}>
              {busy
                ? 'Saving version to Vercel Blob…'
                : existingShareId
                  ? `💾 Save as V${nextVersion} & Share`
                  : '🔗 Save as V1 & Create Share Link'}
            </button>
            {existingShareId && currentVersion === latestVersion && (
              <button
                className="btn"
                disabled={busy}
                onClick={() => handleSave(false)}
                title={`Overwrite V${currentVersion} without incrementing the version number`}
              >
                Update V{currentVersion} in place
              </button>
            )}
          </div>
        )}

        {error && (
          <div style={{ padding: '10px 12px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8, color: '#991b1b', fontSize: 13, marginBottom: 12 }}>
            <div>⚠ {error}</div>
            {conflictMode && (
              <div style={{ marginTop: 8 }}>
                <button className="btn" disabled={busy} onClick={() => handleSave(conflictMode.saveAsNewVersion, true)}>
                  Save as V{nextVersion} anyway (force)
                </button>
              </div>
            )}
          </div>
        )}

        {latestShareUrl && (
          <div style={{ padding: 12, background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 8, marginBottom: versions.length > 0 ? 12 : 0 }}>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6, color: '#334155' }}>
              {publishedRecord
                ? `✓ Saved V${publishedRecord.version} by ${publishedRecord.savedBy || 'Unknown'}`
                : 'Always-latest link (opens newest version)'}
            </div>
            <div className="row" style={{ gap: 8, marginBottom: lockedShareUrl ? 10 : 0 }}>
              <input
                type="text"
                readOnly
                value={latestShareUrl}
                onFocus={(e) => e.target.select()}
                style={{ flex: 1, fontFamily: 'monospace', fontSize: 12 }}
              />
              <button className="btn pri" onClick={() => handleCopyUrl(latestShareUrl, 'latest')}>
                {copiedKind === 'latest' ? '✓ Copied' : 'Copy latest'}
              </button>
              <a className="btn" href={latestShareUrl} target="_blank" rel="noreferrer">
                Open ↗
              </a>
            </div>
            {lockedShareUrl && (
              <>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4, color: '#475569' }}>
                  Pinned snapshot link (always opens V{currentVersion})
                </div>
                <div className="row" style={{ gap: 8 }}>
                  <input
                    type="text"
                    readOnly
                    value={lockedShareUrl}
                    onFocus={(e) => e.target.select()}
                    style={{ flex: 1, fontFamily: 'monospace', fontSize: 12 }}
                  />
                  <button className="btn" onClick={() => handleCopyUrl(lockedShareUrl, 'locked')}>
                    {copiedKind === 'locked' ? '✓ Copied' : `Copy V${currentVersion}`}
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {versions.length > 0 && (
          <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: 12 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: '#334155', marginBottom: 8 }}>
              Saved versions ({versions.length})
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 170, overflowY: 'auto' }}>
              {[...versions].reverse().map((v) => (
                <div
                  key={v.version}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '6px 10px',
                    borderRadius: 6,
                    background: v.version === currentVersion ? '#eff6ff' : '#f8fafc',
                    border: v.version === currentVersion ? '1px solid #93c5fd' : '1px solid #e2e8f0',
                    fontSize: 12,
                  }}
                >
                  <div>
                    <b>V{v.version}</b>
                    {v.version === latestVersion && (
                      <span style={{ marginLeft: 6, fontSize: 10, padding: '1px 6px', borderRadius: 999, background: '#dcfce7', color: '#166534' }}>
                        Latest
                      </span>
                    )}
                    <span style={{ color: '#475569', marginLeft: 8 }}>
                      by <b>{v.savedBy || 'Unknown'}</b> · {new Date(v.savedAt).toLocaleString()}
                    </span>
                    {v.note && <span style={{ color: '#64748b', display: 'block', marginTop: 2 }}>“{v.note}”</span>}
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                    {onSwitchVersion && v.version !== currentVersion && (
                      <button
                        className="btn"
                        style={{ padding: '4px 8px', fontSize: 11 }}
                        onClick={() => {
                          onSwitchVersion(v.version === latestVersion ? undefined : v.version);
                          onClose();
                        }}
                      >
                        Load
                      </button>
                    )}
                    {activeShareId && (
                      <a
                        className="btn"
                        style={{ padding: '4px 8px', fontSize: 11 }}
                        href={buildShareUrl(activeShareId, undefined, '/', v.version)}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Open ↗
                      </a>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/* ==================== STEP 4: MATERIAL SCHEDULE ==================== */
type MatSortField = 'totalQty' | 'name' | 'category' | 'totalCost' | 'materialCost' | 'labourCost' | 'unitRate';
type MatGroupMode = 'category' | 'room' | 'none';

interface FlatRoomItem {
  id: string;
  boqId: string;
  name: string;
  element?: string;
  category: string;
  section: string;
  room: string;
  qty: number;
  unit: string;
  materialRate: number;
  labourRate: number;
  unitRate: number;
  materialCost: number;
  labourCost: number;
  totalCost: number;
}

function sectionRank(sec: string): number {
  const s = sec.toLowerCase();
  if (s.includes('general') || s.includes('whole house') || s.includes('prelim') || s.includes('strip')) return 0;
  if (s.includes('ground') || s.includes('gf')) return 1;
  if (s.includes('first') || s.includes('1f')) return 2;
  if (s.includes('second') || s.includes('2f')) return 3;
  if (s.includes('loft') || s.includes('attic') || s.includes('roof')) return 4;
  if (s.includes('external') || s.includes('outside')) return 5;
  return 10;
}

function MaterialScheduleView({ project, catalog, onChange }: { project: Project; catalog: Catalog; onChange: (p: Project) => void }) {
  const allMaterials = useMemo(() => aggregateMaterials(project, catalog), [project, catalog]);

  const [search, setSearch] = useState('');
  const [surfaceFilter, setSurfaceFilter] = useState<string>('all');
  const [sortField, setSortField] = useState<MatSortField>('totalQty');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [groupMode, setGroupMode] = useState<MatGroupMode>('category');
  const [showMaterialBreakdown, setShowMaterialBreakdown] = useState<boolean>(false);
  const [showLabourBreakdown, setShowLabourBreakdown] = useState<boolean>(false);
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({});
  const [savedTime, setSavedTime] = useState<string>('');

  const handleRateChange = (boqIds: string[], newRate: number, mode: 'combined' | 'materialOnly' | 'labourOnly') => {
    const updatedProject = updateMaterialRate(project, catalog, boqIds, newRate, mode);
    onChange(updatedProject);
  };

  const handleSave = () => {
    const boq = project.boq ?? generateBoq(project, catalog);
    const nextSpec = syncSpecFromBoq(project, boq, catalog);
    onChange({ ...project, boq, spec: nextSpec });
    setSavedTime(new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  };

  const toggleSort = (field: MatSortField) => {
    if (sortField === field) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortField(field);
      setSortDir('desc');
    }
  };

  const toggleRow = (key: string) => {
    setExpandedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const m of allMaterials) set.add(m.category);
    return [...set].sort((a, b) => categoryRank(a) - categoryRank(b) || a.localeCompare(b));
  }, [allMaterials]);

  const filteredAndSorted = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = allMaterials.filter((m) => {
      if (q && !m.name.toLowerCase().includes(q) && !m.category.toLowerCase().includes(q) && !(m.element || '').toLowerCase().includes(q)) {
        return false;
      }
      if (surfaceFilter !== 'all') {
        if (surfaceFilter === 'surface:Floor' && m.element !== 'Floor') return false;
        if (surfaceFilter === 'surface:Walls' && m.element !== 'Walls') return false;
        if (surfaceFilter === 'surface:Ceiling' && m.element !== 'Ceiling') return false;
        if (surfaceFilter.startsWith('cat:') && m.category !== surfaceFilter.slice(4)) return false;
      }
      return true;
    });

    return [...filtered].sort((a, b) => {
      if (groupMode === 'category') {
        const catDiff = categoryRank(a.category) - categoryRank(b.category) || a.category.localeCompare(b.category);
        if (catDiff !== 0) return catDiff;
      }
      let cmp = 0;
      if (sortField === 'totalQty') cmp = a.totalQty - b.totalQty;
      else if (sortField === 'totalCost') cmp = a.totalCost - b.totalCost;
      else if (sortField === 'materialCost') cmp = a.materialCost - b.materialCost;
      else if (sortField === 'labourCost') cmp = a.labourCost - b.labourCost;
      else if (sortField === 'unitRate') cmp = a.unitRate - b.unitRate;
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }, [allMaterials, search, surfaceFilter, sortField, sortDir, groupMode]);

  const roomGroups = useMemo(() => {
    if (groupMode !== 'room') return [];

    const q = search.trim().toLowerCase();
    const items: FlatRoomItem[] = [];

    for (const m of allMaterials) {
      for (const occ of m.occurrences) {
        if (q) {
          const match =
            m.name.toLowerCase().includes(q) ||
            m.category.toLowerCase().includes(q) ||
            (m.element || '').toLowerCase().includes(q) ||
            occ.room.toLowerCase().includes(q) ||
            occ.section.toLowerCase().includes(q);
          if (!match) continue;
        }
        if (surfaceFilter !== 'all') {
          if (surfaceFilter === 'surface:Floor' && m.element !== 'Floor') continue;
          if (surfaceFilter === 'surface:Walls' && m.element !== 'Walls') continue;
          if (surfaceFilter === 'surface:Ceiling' && m.element !== 'Ceiling') continue;
          if (surfaceFilter.startsWith('cat:') && m.category !== surfaceFilter.slice(4)) continue;
        }

        items.push({
          id: `${occ.boqId}-${m.key}`,
          boqId: occ.boqId,
          name: m.name,
          element: m.element,
          category: m.category,
          section: occ.section,
          room: occ.room,
          qty: occ.qty,
          unit: occ.unit,
          materialRate: occ.materialRate,
          labourRate: occ.labourRate,
          unitRate: occ.unitRate,
          materialCost: occ.materialCost,
          labourCost: occ.labourCost,
          totalCost: occ.totalCost,
        });
      }
    }

    const map = new Map<string, { section: string; room: string; items: FlatRoomItem[]; materialTotal: number; labourTotal: number; costTotal: number }>();

    for (const item of items) {
      const key = `${item.section}:::${item.room}`;
      let group = map.get(key);
      if (!group) {
        group = { section: item.section, room: item.room, items: [], materialTotal: 0, labourTotal: 0, costTotal: 0 };
        map.set(key, group);
      }
      group.items.push(item);
      group.materialTotal += item.materialCost;
      group.labourTotal += item.labourCost;
      group.costTotal += item.totalCost;
    }

    for (const group of map.values()) {
      group.items.sort((a, b) => {
        let cmp = 0;
        if (sortField === 'totalQty') cmp = a.qty - b.qty;
        else if (sortField === 'totalCost') cmp = a.totalCost - b.totalCost;
        else if (sortField === 'materialCost') cmp = a.materialCost - b.materialCost;
        else if (sortField === 'labourCost') cmp = a.labourCost - b.labourCost;
        else if (sortField === 'unitRate') cmp = a.unitRate - b.unitRate;
        return sortDir === 'asc' ? cmp : -cmp;
      });
      group.materialTotal = Math.round(group.materialTotal);
      group.labourTotal = Math.round(group.labourTotal);
      group.costTotal = Math.round(group.costTotal);
    }

    return [...map.values()].sort((a, b) => {
      const sDiff = sectionRank(a.section) - sectionRank(b.section);
      if (sDiff !== 0) return sDiff;
      const sName = a.section.localeCompare(b.section);
      if (sName !== 0) return sName;
      return a.room.localeCompare(b.room);
    });
  }, [allMaterials, groupMode, search, surfaceFilter, sortField, sortDir]);

  const categoryTotals = useMemo(() => {
    const map = new Map<string, { material: number; labour: number; total: number }>();
    for (const m of filteredAndSorted) {
      const cur = map.get(m.category) ?? { material: 0, labour: 0, total: 0 };
      cur.material += m.materialCost;
      cur.labour += m.labourCost;
      cur.total += m.totalCost;
      map.set(m.category, cur);
    }
    return map;
  }, [filteredAndSorted]);

  // Summary metrics across the project
  const metrics = useMemo(() => {
    let totalFloorM2 = 0;
    let lvtM2 = 0;
    let floorTileM2 = 0;
    let totalMaterialOnly = 0;
    let totalLabourOnly = 0;
    let totalCombined = 0;

    for (const m of allMaterials) {
      totalMaterialOnly += m.materialCost;
      totalLabourOnly += m.labourCost;
      totalCombined += m.totalCost;
      const lower = m.name.toLowerCase();
      if (m.unit === 'm²' && m.element === 'Floor') {
        totalFloorM2 += m.totalQty;
        if (lower.includes('lvt')) lvtM2 += m.totalQty;
        if (lower.includes('tile')) floorTileM2 += m.totalQty;
      }
    }
    return {
      totalFloorM2: Math.round(totalFloorM2 * 100) / 100,
      lvtM2: Math.round(lvtM2 * 100) / 100,
      floorTileM2: Math.round(floorTileM2 * 100) / 100,
      totalMaterialOnly: Math.round(totalMaterialOnly),
      totalLabourOnly: Math.round(totalLabourOnly),
      totalCombined: Math.round(totalCombined),
    };
  }, [allMaterials]);

  const allExpanded = filteredAndSorted.length > 0 && filteredAndSorted.every((m) => expandedKeys[m.key]);
  const toggleExpandAll = () => {
    if (allExpanded) {
      setExpandedKeys({});
    } else {
      const next: Record<string, boolean> = {};
      for (const m of filteredAndSorted) next[m.key] = true;
      setExpandedKeys(next);
    }
  };

  const sortArrow = (field: MatSortField) => (sortField === field ? (sortDir === 'desc' ? ' ↓' : ' ↑') : '');
  const colSpanCount = 7 + (showMaterialBreakdown ? 2 : 0) + (showLabourBreakdown ? 2 : 0);
  let lastCategory = '';

  return (
    <>
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
        <div>
          <h2>Material Schedule</h2>
          <p className="sub" style={{ margin: 0 }}>
            Aggregated material quantities sorted by category. All unit rates are editable and sync with Specification & Bill of Quantities.
          </p>
        </div>
        <div className="row">
          <button className="btn pri" onClick={handleSave} title="Save rate changes to BoQ and Specification">
            {savedTime ? `✓ Saved (${savedTime})` : 'Save changes'}
          </button>
          {groupMode !== 'room' && (
            <button className="btn" onClick={toggleExpandAll}>
              {allExpanded ? 'Collapse all rooms' : 'Expand all rooms'}
            </button>
          )}
          <button className="btn" onClick={() => exportMaterialsXlsx(project, filteredAndSorted, showMaterialBreakdown, showLabourBreakdown)}>
            Download XLSX
          </button>
          <button className="btn" onClick={() => exportMaterialsCsv(project, filteredAndSorted, showMaterialBreakdown, showLabourBreakdown)}>
            Download CSV
          </button>
          <button className="btn" onClick={() => exportMaterialsPdf(project, filteredAndSorted, showMaterialBreakdown, showLabourBreakdown)}>
            Download PDF
          </button>
        </div>
      </div>

      {/* KPI Summary Cards */}
      <div className="two" style={{ marginBottom: 16 }}>
        <div className="card mat-kpi">
          <span className="muted">Total Flooring Area</span>
          <b className="mat-kpi-val">{metrics.totalFloorM2} m²</b>
          <span className="note">LVT: {metrics.lvtM2} m² · Floor tile: {metrics.floorTileM2} m²</span>
        </div>
        <div className="card mat-kpi">
          <span className="muted">
            {showMaterialBreakdown && !showLabourBreakdown
              ? 'Material Supply Total (excl. labour)'
              : showLabourBreakdown && !showMaterialBreakdown
              ? 'Labour Total (excl. materials)'
              : 'Total Schedule Cost (excl. VAT)'}
          </span>
          <b className="mat-kpi-val">
            {gbp(
              showMaterialBreakdown && !showLabourBreakdown
                ? metrics.totalMaterialOnly
                : showLabourBreakdown && !showMaterialBreakdown
                ? metrics.totalLabourOnly
                : metrics.totalCombined
            )}
          </b>
          <span className="note">
            {showMaterialBreakdown && !showLabourBreakdown
              ? `Combined w/ labour: ${gbp(metrics.totalCombined)}`
              : showLabourBreakdown && !showMaterialBreakdown
              ? `Combined w/ materials: ${gbp(metrics.totalCombined)}`
              : `Material: ${gbp(metrics.totalMaterialOnly)} · Labour: ${gbp(metrics.totalLabourOnly)}`}
          </span>
        </div>
      </div>

      {/* Filter & Sort Controls */}
      <div className="card" style={{ padding: 14, marginBottom: 16 }}>
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <div className="row" style={{ alignItems: 'center', gap: 10 }}>
            <input
              type="text"
              placeholder="Search material (e.g. LVT, Floor tile, Wall tile, Paint)..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{ minWidth: 280 }}
            />
            <select value={surfaceFilter} onChange={(e) => setSurfaceFilter(e.target.value)}>
              <option value="all">All surfaces & categories</option>
              <optgroup label="Category">
                {categories.map((c) => (
                  <option key={c} value={`cat:${c}`}>
                    {c}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Surface / Element">
                <option value="surface:Floor">Floor finishes only</option>
                <option value="surface:Walls">Wall finishes only</option>
                <option value="surface:Ceiling">Ceiling finishes only</option>
              </optgroup>
            </select>
          </div>

          <div className="row" style={{ alignItems: 'center', gap: 14 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, margin: 0, color: 'var(--text)', cursor: 'pointer', fontWeight: 500 }}>
              <input
                type="checkbox"
                checked={groupMode === 'category'}
                onChange={(e) => setGroupMode(e.target.checked ? 'category' : 'none')}
              />
              Group by category
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, margin: 0, color: 'var(--text)', cursor: 'pointer', fontWeight: 500 }}>
              <input
                type="checkbox"
                checked={groupMode === 'room'}
                onChange={(e) => setGroupMode(e.target.checked ? 'room' : 'none')}
              />
              Group by room
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, margin: 0, color: 'var(--text)', cursor: 'pointer', fontWeight: 500 }}>
              <input type="checkbox" checked={showMaterialBreakdown} onChange={(e) => setShowMaterialBreakdown(e.target.checked)} />
              Material-only cost breakdown
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, margin: 0, color: 'var(--text)', cursor: 'pointer', fontWeight: 500 }}>
              <input type="checkbox" checked={showLabourBreakdown} onChange={(e) => setShowLabourBreakdown(e.target.checked)} />
              Labour-only cost breakdown
            </label>
            <select
              value={`${sortField}:${sortDir}`}
              onChange={(e) => {
                const [f, d] = e.target.value.split(':') as [MatSortField, 'asc' | 'desc'];
                setSortField(f);
                setSortDir(d);
              }}
            >
              <option value="totalQty:desc">Sort: Total Qty (High → Low)</option>
              <option value="totalQty:asc">Sort: Total Qty (Low → High)</option>
              <option value="totalCost:desc">Sort: Total Cost (High → Low)</option>
              <option value="totalCost:asc">Sort: Total Cost (Low → High)</option>
              <option value="materialCost:desc">Sort: Material Cost (High → Low)</option>
              <option value="materialCost:asc">Sort: Material Cost (Low → High)</option>
              <option value="labourCost:desc">Sort: Labour Cost (High → Low)</option>
              <option value="labourCost:asc">Sort: Labour Cost (Low → High)</option>
            </select>
          </div>
        </div>
      </div>

      {/* Main Material Schedule Table */}
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table>
          <thead>
            <tr>
              <th>Material / Item</th>
              <th>Surface</th>
              <th className="n sortable-th" onClick={() => toggleSort('totalQty')}>
                {groupMode === 'room' ? 'Qty' : 'Total Qty'}{sortArrow('totalQty')}
              </th>
              <th>Unit</th>
              {showMaterialBreakdown && (
                <>
                  <th className="n">Material Rate £</th>
                  <th className="n sortable-th" onClick={() => toggleSort('materialCost')}>
                    Material Cost{sortArrow('materialCost')}
                  </th>
                </>
              )}
              {showLabourBreakdown && (
                <>
                  <th className="n">Labour Rate £</th>
                  <th className="n sortable-th" onClick={() => toggleSort('labourCost')}>
                    Labour Cost{sortArrow('labourCost')}
                  </th>
                </>
              )}
              <th className="n sortable-th" onClick={() => toggleSort('unitRate')}>
                {showMaterialBreakdown || showLabourBreakdown ? 'Combined Rate £' : 'Rate £'}
                {sortArrow('unitRate')}
              </th>
              <th className="n sortable-th" onClick={() => toggleSort('totalCost')}>
                Total Cost{sortArrow('totalCost')}
              </th>
              <th className="n">{groupMode === 'room' ? 'Category' : 'Rooms / Breakdown'}</th>
            </tr>
          </thead>
          <tbody>
            {groupMode === 'room' ? (
              <>
                {roomGroups.length === 0 && (
                  <tr>
                    <td colSpan={colSpanCount} className="muted" style={{ textAlign: 'center', padding: 24 }}>
                      No matching materials found.
                    </td>
                  </tr>
                )}
                {roomGroups.map((rg) => (
                  <React.Fragment key={`room-${rg.section}-${rg.room}`}>
                    <tr className="grp">
                      <td colSpan={colSpanCount}>
                        {rg.section} · {rg.room}
                      </td>
                    </tr>
                    {rg.items.map((item) => (
                      <tr key={item.id}>
                        <td>
                          <b>{item.name}</b>
                        </td>
                        <td>{item.element ? <span className="pill">{item.element}</span> : <span className="muted">–</span>}</td>
                        <td className="n">
                          <b>{item.qty}</b>
                        </td>
                        <td>{item.unit}</td>
                        {showMaterialBreakdown && (
                          <>
                            <td className="n">
                              <input
                                type="number"
                                step="any"
                                value={item.materialRate}
                                onChange={(e) => handleRateChange([item.boqId], +e.target.value, 'materialOnly')}
                                title="Edit material supply unit rate"
                              />
                            </td>
                            <td className="n" style={{ color: 'var(--brand)', fontWeight: 600 }}>
                              {gbp(item.materialCost)}
                            </td>
                          </>
                        )}
                        {showLabourBreakdown && (
                          <>
                            <td className="n">
                              <input
                                type="number"
                                step="any"
                                value={item.labourRate}
                                onChange={(e) => handleRateChange([item.boqId], +e.target.value, 'labourOnly')}
                                title="Edit labour unit rate"
                              />
                            </td>
                            <td className="n" style={{ color: '#8a5a00', fontWeight: 600 }}>
                              {gbp(item.labourCost)}
                            </td>
                          </>
                        )}
                        <td className="n">
                          <input
                            type="number"
                            step="any"
                            value={item.unitRate}
                            onChange={(e) => handleRateChange([item.boqId], +e.target.value, 'combined')}
                            title="Edit unit rate"
                          />
                        </td>
                        <td className="n">
                          <b>{gbp(item.totalCost)}</b>
                        </td>
                        <td className="n">
                          <span className="muted" style={{ fontSize: 12 }}>
                            {item.category}
                          </span>
                        </td>
                      </tr>
                    ))}
                    <tr className="room-subtot">
                      <td colSpan={5} className="lbl">
                        {rg.room} subtotal:
                      </td>
                      {showMaterialBreakdown && (
                        <>
                          <td className="n val" style={{ color: 'var(--brand)' }}>
                            <b>{gbp(rg.materialTotal)}</b>
                          </td>
                          <td />
                        </>
                      )}
                      {showLabourBreakdown && (
                        <>
                          <td className="n val" style={{ color: '#8a5a00' }}>
                            <b>{gbp(rg.labourTotal)}</b>
                          </td>
                          <td />
                        </>
                      )}
                      <td className="n val">
                        <b>{gbp(rg.costTotal)}</b>
                      </td>
                      <td />
                    </tr>
                  </React.Fragment>
                ))}
              </>
            ) : (
              <>
                {filteredAndSorted.length === 0 && (
                  <tr>
                    <td colSpan={colSpanCount} className="muted" style={{ textAlign: 'center', padding: 24 }}>
                      No matching materials found.
                    </td>
                  </tr>
                )}
                {filteredAndSorted.map((m, idx) => {
                  const isExp = Boolean(expandedKeys[m.key]);
                  const showCatHeader = groupMode === 'category' && m.category !== lastCategory;
                  lastCategory = m.category;
                  const next = filteredAndSorted[idx + 1];
                  const isLastInCat = groupMode === 'category' && (!next || next.category !== m.category);
                  const catTot = categoryTotals.get(m.category);
                  const allBoqIds = m.occurrences.map((o) => o.boqId);

                  return (
                    <React.Fragment key={m.key}>
                      {showCatHeader && (
                        <tr className="grp">
                          <td colSpan={colSpanCount}>{m.category}</td>
                        </tr>
                      )}
                      <tr className={isExp ? 'mat-row-open' : ''}>
                        <td>
                          <b>{m.name}</b>
                        </td>
                        <td>{m.element ? <span className="pill">{m.element}</span> : <span className="muted">–</span>}</td>
                        <td className="n">
                          <b>{m.totalQty}</b>
                        </td>
                        <td>{m.unit}</td>
                        {showMaterialBreakdown && (
                          <>
                            <td className="n">
                              <input
                                type="number"
                                step="any"
                                value={m.materialRate}
                                onChange={(e) => handleRateChange(allBoqIds, +e.target.value, 'materialOnly')}
                                title="Edit material supply unit rate"
                              />
                            </td>
                            <td className="n" style={{ color: 'var(--brand)', fontWeight: 600 }}>
                              {gbp(m.materialCost)}
                            </td>
                          </>
                        )}
                        {showLabourBreakdown && (
                          <>
                            <td className="n">
                              <input
                                type="number"
                                step="any"
                                value={m.labourRate}
                                onChange={(e) => handleRateChange(allBoqIds, +e.target.value, 'labourOnly')}
                                title="Edit labour unit rate"
                              />
                            </td>
                            <td className="n" style={{ color: '#8a5a00', fontWeight: 600 }}>
                              {gbp(m.labourCost)}
                            </td>
                          </>
                        )}
                        <td className="n">
                          <input
                            type="number"
                            step="any"
                            value={m.unitRate}
                            onChange={(e) => handleRateChange(allBoqIds, +e.target.value, 'combined')}
                            title="Edit unit rate across all rooms using this material"
                          />
                        </td>
                        <td className="n">
                          <b>{gbp(m.totalCost)}</b>
                        </td>
                        <td className="n">
                          <button className="btn opening-btn" onClick={() => toggleRow(m.key)}>
                            {m.roomCount === 1 && m.occurrences[0]?.room === 'Whole house'
                              ? 'Whole house'
                              : `${m.roomCount} ${m.roomCount === 1 ? 'room' : 'rooms'}`}{' '}
                            {isExp ? '▴' : '▾'}
                          </button>
                        </td>
                      </tr>
                      {isExp && (
                        <tr className="opening-drawer">
                          <td colSpan={colSpanCount}>
                            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6, color: 'var(--muted)' }}>
                              Room-by-room breakdown for {m.name} (Total: {m.totalQty} {m.unit})
                            </div>
                            <table style={{ background: '#fff', borderRadius: 6, overflow: 'hidden', border: '1px solid var(--line)' }}>
                              <thead>
                                <tr>
                                  <th>Section / Level</th>
                                  <th>Room</th>
                                  <th className="n">Qty</th>
                                  <th>Unit</th>
                                  {showMaterialBreakdown && (
                                    <>
                                      <th className="n">Material Rate £</th>
                                      <th className="n">Material Cost</th>
                                    </>
                                  )}
                                  {showLabourBreakdown && (
                                    <>
                                      <th className="n">Labour Rate £</th>
                                      <th className="n">Labour Cost</th>
                                    </>
                                  )}
                                  <th className="n">{showMaterialBreakdown || showLabourBreakdown ? 'Combined Rate £' : 'Rate £'}</th>
                                  <th className="n">Subtotal</th>
                                </tr>
                              </thead>
                              <tbody>
                                {m.occurrences.map((occ, oIdx) => (
                                  <tr key={`${occ.boqId}-${oIdx}`}>
                                    <td className="muted">{occ.section}</td>
                                    <td>
                                      <b>{occ.room}</b>
                                    </td>
                                    <td className="n">{occ.qty}</td>
                                    <td>{occ.unit}</td>
                                    {showMaterialBreakdown && (
                                      <>
                                        <td className="n">
                                          <input
                                            type="number"
                                            step="any"
                                            value={occ.materialRate}
                                            onChange={(e) => handleRateChange([occ.boqId], +e.target.value, 'materialOnly')}
                                          />
                                        </td>
                                        <td className="n" style={{ color: 'var(--brand)' }}>
                                          {gbp(occ.materialCost)}
                                        </td>
                                      </>
                                    )}
                                    {showLabourBreakdown && (
                                      <>
                                        <td className="n">
                                          <input
                                            type="number"
                                            step="any"
                                            value={occ.labourRate}
                                            onChange={(e) => handleRateChange([occ.boqId], +e.target.value, 'labourOnly')}
                                          />
                                        </td>
                                        <td className="n" style={{ color: '#8a5a00' }}>
                                          {gbp(occ.labourCost)}
                                        </td>
                                      </>
                                    )}
                                    <td className="n">
                                      <input
                                        type="number"
                                        step="any"
                                        value={occ.unitRate}
                                        onChange={(e) => handleRateChange([occ.boqId], +e.target.value, 'combined')}
                                      />
                                    </td>
                                    <td className="n">
                                      <b>{gbp(occ.totalCost)}</b>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      )}
                      {isLastInCat && catTot && (
                        <tr className="room-subtot">
                          <td colSpan={5} className="lbl">
                            {m.category} subtotal:
                          </td>
                          {showMaterialBreakdown && (
                            <>
                              <td className="n val" style={{ color: 'var(--brand)' }}>
                                <b>{gbp(catTot.material)}</b>
                              </td>
                              <td />
                            </>
                          )}
                          {showLabourBreakdown && (
                            <>
                              <td className="n val" style={{ color: '#8a5a00' }}>
                                <b>{gbp(catTot.labour)}</b>
                              </td>
                              <td />
                            </>
                          )}
                          <td className="n val">
                            <b>{gbp(catTot.total)}</b>
                          </td>
                          <td />
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

/* ==================== LIBRARY ==================== */
function LibraryView({
  catalog,
  state,
  onChange,
  onUpdateProject,
}: {
  catalog: Catalog;
  state: UserLibraryState;
  onChange: (s: UserLibraryState) => void | Promise<void>;
  onUpdateProject: () => void | Promise<void>;
}) {
  const [priceCheck, setPriceCheck] = useState<CatalogItem | null>(null);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [groupMode, setGroupMode] = useState<'category' | 'room' | 'none'>('category');
  const [savedTime, setSavedTime] = useState<string>('');
  const [updatedTime, setUpdatedTime] = useState<string>('');

  const handleSave = async () => {
    await onChange(state);
    setSavedTime(new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  };

  const handleUpdateProject = async () => {
    await onUpdateProject();
    setUpdatedTime(new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  };

  const updateItem = (it: CatalogItem, patch: Partial<CatalogItem>) => {
    const dated = { ...patch, lastUpdated: new Date().toISOString().slice(0, 10) };
    if (it.custom) {
      onChange({ ...state, custom: state.custom.map((c) => (c.id === it.id ? { ...c, ...dated } : c)) });
    } else {
      onChange({ ...state, overrides: { ...state.overrides, [it.id]: { ...(state.overrides[it.id] ?? {}), ...dated } } });
    }
  };

  const deleteItem = (it: CatalogItem) => {
    if (it.custom) {
      const nextCustom = (state.custom || []).filter((c) => c.id !== it.id);
      const nextDeleted = Array.from(new Set([...(state.deleted || []), it.id]));
      onChange({ ...state, custom: nextCustom, deleted: nextDeleted });
    } else {
      const nextOverrides = { ...(state.overrides || {}) };
      delete nextOverrides[it.id];
      const nextDeleted = Array.from(new Set([...(state.deleted || []), it.id]));
      onChange({ ...state, overrides: nextOverrides, deleted: nextDeleted });
    }
  };

  const addItemUnderCategory = (categoryName: string) => {
    let defaultUnit = 'No.';
    let defaultCat = categoryName;
    const catLower = categoryName.toLowerCase();
    if (catLower.includes('finish')) {
      defaultUnit = 'm²';
      defaultCat = 'Wall finish';
    } else if (catLower.includes('worktop')) {
      defaultUnit = 'm²';
      defaultCat = 'Kitchen worktop';
    } else if (catLower.includes('internal') || catLower.includes('enabling')) {
      defaultUnit = 'm²';
      defaultCat = 'Internal & enabling';
    } else if (catLower.includes('services')) {
      defaultUnit = 'm²';
      defaultCat = 'Services';
    } else if (catLower.includes('structure') || catLower.includes('envelope')) {
      defaultUnit = 'm²';
      defaultCat = 'Structure & envelope';
    } else if (catLower.includes('fixture')) {
      defaultUnit = 'No.';
      defaultCat = 'Sanitaryware';
    } else if (catLower.includes('kitchen units')) {
      defaultUnit = 'm²';
      defaultCat = 'Kitchen units';
    } else if (catLower.includes('lighting')) {
      defaultUnit = 'No.';
      defaultCat = 'Lighting';
    } else if (catLower.includes('heating')) {
      defaultUnit = 'No.';
      defaultCat = 'Heating';
    }

    const newItem = newCustomItem({
      name: 'New item',
      category: defaultCat,
      unit: defaultUnit,
      material: 0,
      labour: 0,
    });

    onChange({
      ...state,
      custom: [...(state.custom || []), newItem],
    });
  };

  const addItemUnderRoom = (roomName: string) => {
    let defaultCat = 'Custom';
    let defaultUnit = 'No.';
    const rLower = roomName.toLowerCase();
    if (rLower.includes('kitchen')) {
      defaultCat = 'Kitchen';
      defaultUnit = 'No.';
    } else if (rLower.includes('bath') || rLower.includes('suite') || rLower.includes('wc')) {
      defaultCat = 'Sanitaryware';
      defaultUnit = 'No.';
    } else if (rLower.includes('living') || rLower.includes('bed') || rLower.includes('hall')) {
      defaultCat = 'Wall finish';
      defaultUnit = 'm²';
    } else if (rLower.includes('whole house') || rLower.includes('enabling')) {
      defaultCat = 'Services';
      defaultUnit = 'm²';
    }

    const newItem = newCustomItem({
      name: 'New item',
      category: defaultCat,
      unit: defaultUnit,
      material: 0,
      labour: 0,
    });

    onChange({
      ...state,
      custom: [...(state.custom || []), newItem],
    });
  };

  const addCustom = () => onChange({ ...state, custom: [newCustomItem({ name: 'Custom item', category: 'Custom', unit: 'No.' }), ...state.custom] });

  const handleImport = (file: File) => {
    file.text().then((txt) => {
      const parsed = importLibraryJson(txt, MASTER);
      onChange({ ...state, ...parsed });
    });
  };

  const distinctCategories = useMemo(() => {
    const set = new Set<string>();
    for (const it of catalog.items) {
      if (it.category) set.add(it.category);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [catalog.items]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return catalog.items.filter((it) => {
      if (q) {
        const matchesQ =
          it.name.toLowerCase().includes(q) ||
          it.category.toLowerCase().includes(q) ||
          catalogMajorCategory(it.category).toLowerCase().includes(q) ||
          (it.searchTerm || '').toLowerCase().includes(q);
        if (!matchesQ) return false;
      }
      if (categoryFilter !== 'all') {
        if (categoryFilter.startsWith('grp:')) {
          const grp = categoryFilter.slice(4);
          if (catalogMajorCategory(it.category) !== grp) return false;
        } else if (categoryFilter.startsWith('cat:')) {
          const cat = categoryFilter.slice(4);
          if (it.category !== cat) return false;
        }
      }
      return true;
    });
  }, [catalog.items, search, categoryFilter]);

  const categoryGroups = useMemo(() => {
    const map = new Map<string, CatalogItem[]>();
    for (const maj of MATERIAL_CATEGORY_ORDER) {
      map.set(maj, []);
    }
    for (const it of filteredItems) {
      const maj = catalogMajorCategory(it.category);
      if (!map.has(maj)) map.set(maj, []);
      map.get(maj)!.push(it);
    }
    for (const items of map.values()) {
      items.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
    }
    const groups: { category: string; items: CatalogItem[] }[] = [];
    for (const [catName, items] of map.entries()) {
      if (items.length > 0 || (!search && categoryFilter === 'all')) {
        groups.push({ category: catName, items });
      }
    }
    groups.sort((a, b) => categoryRank(a.category) - categoryRank(b.category));
    return groups;
  }, [filteredItems, search, categoryFilter]);

  const categorySorted = useMemo(() => {
    return [...filteredItems].sort((a, b) => {
      const majA = catalogMajorCategory(a.category);
      const majB = catalogMajorCategory(b.category);
      const rDiff = categoryRank(majA) - categoryRank(majB);
      if (rDiff !== 0) return rDiff;
      const cDiff = a.category.localeCompare(b.category);
      if (cDiff !== 0) return cDiff;
      return a.name.localeCompare(b.name);
    });
  }, [filteredItems]);

  const roomGroups = useMemo(() => {
    if (groupMode !== 'room') return [];
    const itemMap = new Map<string, CatalogItem>();
    for (const it of filteredItems) itemMap.set(it.id, it);

    const roomItemMap = getRoomItemIds(catalog);
    const groups: { room: string; items: CatalogItem[] }[] = [];

    for (const roomName of ROOM_ORDER) {
      const idSet = roomItemMap[roomName];
      if (!idSet) continue;
      const items: CatalogItem[] = [];
      for (const id of idSet) {
        const it = itemMap.get(id);
        if (it) items.push(it);
      }
      if (items.length > 0) {
        items.sort((a, b) => {
          const rDiff = categoryRank(catalogMajorCategory(a.category)) - categoryRank(catalogMajorCategory(b.category));
          if (rDiff !== 0) return rDiff;
          return a.name.localeCompare(b.name);
        });
        groups.push({ room: roomName, items });
      }
    }
    return groups;
  }, [filteredItems, groupMode, catalog]);

  const renderItemRow = (it: CatalogItem, keyPrefix = '') => (
    <tr key={`${keyPrefix}${it.id}`}>
      <td>
        <input className="txt" value={it.name} onChange={(e) => updateItem(it, { name: e.target.value })} />
        {it.custom && <span className="pill" style={{ marginLeft: 6 }}>custom</span>}
      </td>
      <td>
        <input style={{ width: 130 }} value={it.category} onChange={(e) => updateItem(it, { category: e.target.value })} />
      </td>
      <td>
        <input style={{ width: 54 }} value={it.unit} onChange={(e) => updateItem(it, { unit: e.target.value })} />
      </td>
      <td className="n">
        <input type="number" step="any" value={it.material} onChange={(e) => updateItem(it, { material: +e.target.value })} />
      </td>
      <td className="n">
        <input type="number" step="any" value={it.labour} onChange={(e) => updateItem(it, { labour: +e.target.value })} />
      </td>
      <td className="n">
        <b>{gbp(it.material + it.labour)}</b>
      </td>
      <td className="muted">{it.lastUpdated || '2026-11-09'}</td>
      <td>
        <button className="btn" onClick={() => setPriceCheck(it)}>
          Search retailers ↗
        </button>
      </td>
      <td style={{ textAlign: 'center', width: 44, padding: '6px 4px' }}>
        <button
          type="button"
          className="btn"
          style={{
            padding: '3px 8px',
            fontSize: '13px',
            fontWeight: 700,
            lineHeight: 1,
            color: '#dc2626',
            borderColor: '#fca5a5',
            background: '#fff5f5',
            cursor: 'pointer',
            borderRadius: '4px',
          }}
          title={`Delete ${it.name}`}
          aria-label={`Delete ${it.name}`}
          onClick={() => deleteItem(it)}
        >
          ✕
        </button>
      </td>
    </tr>
  );

  return (
    <>
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
        <div>
          <h2>Cost Library</h2>
          <p className="sub" style={{ margin: 0 }}>
            Master rates live in <code>library agent/cost_catalog.json</code> (all prices exclude VAT). Edit any rate inline or add your own custom items.
          </p>
        </div>
        <div className="row">
          <button className="btn pri" onClick={handleSave} title="Save library cost changes">
            {savedTime ? `✓ Saved (${savedTime})` : 'Save'}
          </button>
          <button className="btn pri" onClick={handleUpdateProject} title="Apply updated library costs to project items">
            {updatedTime ? `✓ Project updated (${updatedTime})` : 'Update project'}
          </button>
          <label className="btn">
            Import JSON
            <input type="file" accept=".json" style={{ display: 'none' }} onChange={(e) => e.target.files?.[0] && handleImport(e.target.files[0])} />
          </label>
          <button className="btn" onClick={() => downloadText(exportLibraryJson(catalog), 'cost_catalog.json')}>
            Export JSON
          </button>
          <button className="btn" onClick={addCustom}>
            + Add custom item
          </button>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <h3>Quick estimate (£/m²) presets</h3>
        <div className="row">
          {catalog.quickRates.map((q) => (
            <div key={q.id}>
              <label>{q.name} (£/m²)</label>
              <input
                type="number"
                value={q.ratePerM2}
                onChange={(e) => onChange({ ...state, quickRateOverrides: { ...(state.quickRateOverrides ?? {}), [q.id]: +e.target.value } })}
              />
            </div>
          ))}
        </div>
      </div>

      {/* Filter & Group Controls */}
      <div className="card" style={{ padding: 14, marginBottom: 16 }}>
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <div className="row" style={{ alignItems: 'center', gap: 10 }}>
            <input
              type="text"
              placeholder="Search library items (e.g. LVT, Tile, Bath, Radiator)..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{ minWidth: 280 }}
            />
            <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
              <option value="all">All surfaces &amp; categories</option>
              <optgroup label="Major Heading">
                <option value="grp:Finishes">Finishes</option>
                <option value="grp:Fixtures">Fixtures</option>
                <option value="grp:Structure & envelope">Structure &amp; envelope</option>
                <option value="grp:Worktop">Worktop</option>
                <option value="grp:Kitchen units">Kitchen units</option>
                <option value="grp:Lighting">Lighting</option>
                <option value="grp:Heating">Heating</option>
                <option value="grp:Services">Services</option>
                <option value="grp:Internal & enabling">Internal &amp; enabling</option>
                <option value="grp:Others">Others</option>
                <option value="grp:Custom">Custom</option>
              </optgroup>
              <optgroup label="Specific Category">
                {distinctCategories.map((c) => (
                  <option key={c} value={`cat:${c}`}>
                    {c}
                  </option>
                ))}
              </optgroup>
            </select>
          </div>

          <div className="row" style={{ alignItems: 'center', gap: 14 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, margin: 0, color: 'var(--text)', cursor: 'pointer', fontWeight: 500 }}>
              <input
                type="checkbox"
                checked={groupMode === 'category'}
                onChange={(e) => setGroupMode(e.target.checked ? 'category' : 'none')}
              />
              Group by category
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, margin: 0, color: 'var(--text)', cursor: 'pointer', fontWeight: 500 }}>
              <input
                type="checkbox"
                checked={groupMode === 'room'}
                onChange={(e) => setGroupMode(e.target.checked ? 'room' : 'none')}
              />
              Group by room
            </label>
          </div>
        </div>
      </div>

      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table>
          <thead>
            <tr>
              <th>Item</th>
              <th>Category</th>
              <th>Unit</th>
              <th className="n">Material £</th>
              <th className="n">Labour £</th>
              <th className="n">Combined £</th>
              <th>Updated</th>
              <th>Price check</th>
              <th style={{ width: 44, textAlign: 'center' }}></th>
            </tr>
          </thead>
          <tbody>
            {groupMode === 'room' ? (
              <>
                {roomGroups.length === 0 && (
                  <tr>
                    <td colSpan={9} className="muted" style={{ textAlign: 'center', padding: 24 }}>
                      No matching items found.
                    </td>
                  </tr>
                )}
                {roomGroups.map((rg) => (
                  <React.Fragment key={`room-grp-${rg.room}`}>
                    <tr className="grp">
                      <td colSpan={9}>
                        {rg.room} ({rg.items.length} {rg.items.length === 1 ? 'item' : 'items'})
                      </td>
                    </tr>
                    {rg.items.map((it) => renderItemRow(it, `${rg.room}-`))}
                    <tr>
                      <td colSpan={9} style={{ padding: '8px 12px', background: '#fafbfc', borderBottom: '1px solid var(--line)' }}>
                        <button
                          type="button"
                          className="btn"
                          style={{
                            border: '1px dashed #b8c0cc',
                            background: '#ffffff',
                            color: 'var(--brand)',
                            fontSize: '12.5px',
                            fontWeight: 600,
                            padding: '5px 14px',
                            cursor: 'pointer',
                            borderRadius: '5px',
                          }}
                          title={`Add item under ${rg.room}`}
                          onClick={() => addItemUnderRoom(rg.room)}
                        >
                          + Add item
                        </button>
                      </td>
                    </tr>
                  </React.Fragment>
                ))}
              </>
            ) : groupMode === 'category' ? (
              <>
                {categoryGroups.length === 0 && (
                  <tr>
                    <td colSpan={9} className="muted" style={{ textAlign: 'center', padding: 24 }}>
                      No matching items found.
                    </td>
                  </tr>
                )}
                {categoryGroups.map((cg) => (
                  <React.Fragment key={`cat-grp-${cg.category}`}>
                    <tr className="grp">
                      <td colSpan={9}>{cg.category}</td>
                    </tr>
                    {cg.items.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="muted" style={{ padding: '8px 12px', fontSize: '12px' }}>
                          No items in this category.
                        </td>
                      </tr>
                    ) : (
                      cg.items.map((it) => renderItemRow(it, `${cg.category}-`))
                    )}
                    <tr>
                      <td colSpan={9} style={{ padding: '8px 12px', background: '#fafbfc', borderBottom: '1px solid var(--line)' }}>
                        <button
                          type="button"
                          className="btn"
                          style={{
                            border: '1px dashed #b8c0cc',
                            background: '#ffffff',
                            color: 'var(--brand)',
                            fontSize: '12.5px',
                            fontWeight: 600,
                            padding: '5px 14px',
                            cursor: 'pointer',
                            borderRadius: '5px',
                          }}
                          title={`Add item under ${cg.category}`}
                          onClick={() => addItemUnderCategory(cg.category)}
                        >
                          + Add item
                        </button>
                      </td>
                    </tr>
                  </React.Fragment>
                ))}
              </>
            ) : (
              <>
                {filteredItems.length === 0 && (
                  <tr>
                    <td colSpan={9} className="muted" style={{ textAlign: 'center', padding: 24 }}>
                      No matching items found.
                    </td>
                  </tr>
                )}
                {filteredItems.map((it) => renderItemRow(it))}
                <tr>
                  <td colSpan={9} style={{ padding: '8px 12px', background: '#fafbfc', borderBottom: '1px solid var(--line)' }}>
                    <button
                      type="button"
                      className="btn"
                      style={{
                        border: '1px dashed #b8c0cc',
                        background: '#ffffff',
                        color: 'var(--brand)',
                        fontSize: '12.5px',
                        fontWeight: 600,
                        padding: '5px 14px',
                        cursor: 'pointer',
                        borderRadius: '5px',
                      }}
                      title="Add item"
                      onClick={() => addItemUnderCategory('Others')}
                    >
                      + Add item
                    </button>
                  </td>
                </tr>
              </>
            )}
          </tbody>
        </table>
      </div>

      {priceCheck && (
        <div className="modal-bg" onClick={() => setPriceCheck(null)}>
          <div className="card modal" onClick={(e) => e.stopPropagation()}>
            <h3>Live price check: {priceCheck.name}</h3>
            <p className="sub">Click a retailer to open its live search results in a new tab, then paste the price (excl. VAT) below.</p>
            <div className="row" style={{ marginBottom: 14 }}>
              {retailerLinks(catalog, priceCheck).map((r) => (
                <a key={r.name} className="btn" href={r.url} target="_blank" rel="noreferrer">
                  {r.name} ↗
                </a>
              ))}
            </div>
            <div className="row">
              <div>
                <label>Material supply £ / {priceCheck.unit}</label>
                <input
                  type="number"
                  step="any"
                  value={priceCheck.material}
                  onChange={(e) => {
                    const next = { ...priceCheck, material: +e.target.value };
                    setPriceCheck(next);
                    updateItem(priceCheck, { material: +e.target.value });
                  }}
                />
              </div>
              <div>
                <label>Trade labour £ / {priceCheck.unit}</label>
                <input
                  type="number"
                  step="any"
                  value={priceCheck.labour}
                  onChange={(e) => {
                    const next = { ...priceCheck, labour: +e.target.value };
                    setPriceCheck(next);
                    updateItem(priceCheck, { labour: +e.target.value });
                  }}
                />
              </div>
            </div>
            <div className="actions">
              <button className="btn pri" onClick={() => setPriceCheck(null)}>
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
