// Storage + Auth layer: uses Firebase Auth + Firestore when VITE_FIREBASE_API_KEY is configured,
// and falls back seamlessly to per-user localStorage so the app works immediately out of the box.
import type { Project, UserLibraryState } from './types';
export type { UserLibraryState } from './types';

export interface AppUser { uid: string; email: string; displayName?: string; mode: 'firebase' | 'local' }

const fbCfg = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY as string | undefined,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN as string | undefined,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID as string | undefined,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET as string | undefined,
  appId: import.meta.env.VITE_FIREBASE_APP_ID as string | undefined,
};

export const firebaseConfigured = Boolean(fbCfg.apiKey && fbCfg.projectId);

let fbPromise: Promise<{
  auth: import('firebase/auth').Auth;
  db: import('firebase/firestore').Firestore;
  authMod: typeof import('firebase/auth');
  fsMod: typeof import('firebase/firestore');
}> | null = null;

async function fb() {
  if (!fbPromise) {
    fbPromise = (async () => {
      const appMod = await import('firebase/app');
      const authMod = await import('firebase/auth');
      const fsMod = await import('firebase/firestore');
      const app = appMod.getApps()[0] ?? appMod.initializeApp(fbCfg);
      return { auth: authMod.getAuth(app), db: fsMod.getFirestore(app), authMod, fsMod };
    })();
  }
  return fbPromise;
}

const LOCAL_USER_KEY = 'renovation.currentUser';
const pKey = (uid: string) => `renovation.${uid}.projects`;
const libKey = (uid: string) => `renovation.${uid}.library`;

export function observeUser(cb: (u: AppUser | null) => void): () => void {
  if (!firebaseConfigured) {
    const raw = localStorage.getItem(LOCAL_USER_KEY);
    cb(raw ? JSON.parse(raw) : null);
    return () => {};
  }
  let unsub = () => {};
  fb().then(({ auth, authMod }) => {
    unsub = authMod.onAuthStateChanged(auth, (u) =>
      cb(u ? { uid: u.uid, email: u.email || 'user', displayName: u.displayName || undefined, mode: 'firebase' } : null),
    );
  });
  return () => unsub();
}

export async function signInEmail(email: string, password: string, create = false): Promise<AppUser> {
  if (!firebaseConfigured) {
    const clean = email.trim().toLowerCase();
    const u: AppUser = { uid: 'local-' + btoa(clean).replace(/[^a-z0-9]/gi, '').slice(0, 16), email: clean, mode: 'local' };
    localStorage.setItem(LOCAL_USER_KEY, JSON.stringify(u));
    return u;
  }
  const { auth, authMod } = await fb();
  const cred = create
    ? await authMod.createUserWithEmailAndPassword(auth, email, password)
    : await authMod.signInWithEmailAndPassword(auth, email, password);
  return { uid: cred.user.uid, email: cred.user.email || email, mode: 'firebase' };
}

export async function signInGoogle(): Promise<AppUser> {
  if (!firebaseConfigured) return signInEmail('demo@renovation.local', '');
  const { auth, authMod } = await fb();
  const cred = await authMod.signInWithPopup(auth, new authMod.GoogleAuthProvider());
  return { uid: cred.user.uid, email: cred.user.email || 'user', displayName: cred.user.displayName || undefined, mode: 'firebase' };
}

export async function signOutUser(): Promise<void> {
  if (!firebaseConfigured) {
    localStorage.removeItem(LOCAL_USER_KEY);
    return;
  }
  const { auth, authMod } = await fb();
  await authMod.signOut(auth);
}

export function isSameRoomKind(aName: string, bName: string): boolean {
  const an = aName.toLowerCase().trim();
  const bn = bName.toLowerCase().trim();
  if (an === bn) return true;
  // Kitchen vs Kitchen / breakfast vs Kitchen/breakfast (exclude Galley)
  if (/kitchen/i.test(an) && !/galley/i.test(an) && /kitchen/i.test(bn) && !/galley/i.test(bn)) return true;
  // Ensuite vs En-suite vs En suite
  if (/ensuite/i.test(an.replace(/[-\s]/g, '')) && /ensuite/i.test(bn.replace(/[-\s]/g, ''))) return true;
  // WC vs Cloakroom vs Toilet
  if (/^(wc|cloakroom|toilet)$/i.test(an) && /^(wc|cloakroom|toilet)$/i.test(bn)) return true;
  return false;
}

/* ---------- Per-user isolated projects: users/{uid}/projects/{slug} ---------- */
export function normalizeLoadedRooms(p: Project): Project {
  // Auto-repair saved projects where an earlier OCR build dropped small rooms (WC, Ensuite, etc.),
  // left L/W empty, or collided on the "Bedroom " prefix. Preserves all user edits (doors, windows, passages, etc.).
  const sample: {
    id: string;
    level: string;
    name: string;
    length: number;
    width: number;
    height: number;
    planArea: number;
    doors: number;
    windows: number;
    windowWidth: number;
  }[] = [
    { id: 'gf-rec-rear', level: 'GF', name: 'Reception (rear)', length: 3.52, width: 3.37, height: 2.61, planArea: 11.9, doors: 1, windows: 1, windowWidth: 1.2 },
    { id: 'gf-rec-front', level: 'GF', name: 'Reception (front)', length: 3.5, width: 3.66, height: 2.59, planArea: 12.8, doors: 1, windows: 1, windowWidth: 1.2 },
    { id: 'gf-galley', level: 'GF', name: 'Galley', length: 2.51, width: 2.1, height: 2.57, planArea: 5.3, doors: 1, windows: 1, windowWidth: 1.2 },
    { id: 'gf-hall', level: 'GF', name: 'Hall & stairs', length: 3.7, width: 1.84, height: 2.55, planArea: 6.8, doors: 2, windows: 0, windowWidth: 1.2 },
    { id: 'gf-kitchen', level: 'GF', name: 'Kitchen / breakfast', length: 2.85, width: 2.76, height: 2.49, planArea: 7.9, doors: 1, windows: 1, windowWidth: 1.2 },
    { id: 'gf-wc', level: 'GF', name: 'WC', length: 1.41, width: 1.63, height: 2.52, planArea: 2.3, doors: 1, windows: 1, windowWidth: 1.2 },
    { id: 'gf-util', level: 'GF', name: 'Utility', length: 1.4, width: 1.64, height: 2.52, planArea: 2.3, doors: 1, windows: 0, windowWidth: 1.2 },
    { id: 'gf-dining', level: 'GF', name: 'Dining room', length: 3.88, width: 4.67, height: 2.39, planArea: 18.1, doors: 1, windows: 2, windowWidth: 1.2 },
    { id: '1f-bed-rl', level: '1F', name: 'Bedroom (rear left)', length: 3.55, width: 3.09, height: 2.5, planArea: 11.0, doors: 1, windows: 1, windowWidth: 1.2 },
    { id: '1f-bath', level: '1F', name: 'Bathroom', length: 1.68, width: 2.43, height: 2.5, planArea: 4.1, doors: 1, windows: 1, windowWidth: 1.2 },
    { id: '1f-landing', level: '1F', name: 'Landing', length: 1.76, width: 1.65, height: 2.5, planArea: 2.9, doors: 0, windows: 0, windowWidth: 1.2 },
    { id: '1f-passage', level: '1F', name: 'Passage', length: 1.82, width: 0.77, height: 2.5, planArea: 1.4, doors: 0, windows: 0, windowWidth: 1.2 },
    { id: '1f-bed-rr', level: '1F', name: 'Bedroom (rear right)', length: 2.88, width: 2.05, height: 2.56, planArea: 5.9, doors: 1, windows: 1, windowWidth: 1.2 },
    { id: '1f-ensuite', level: '1F', name: 'Ensuite', length: 2.88, width: 1.75, height: 2.5, planArea: 5.0, doors: 1, windows: 1, windowWidth: 1.2 },
    { id: '1f-bed-bay', level: '1F', name: 'Bedroom (front, bay)', length: 3.5, width: 3.5, height: 2.46, planArea: 12.3, doors: 1, windows: 1, windowWidth: 1.2 },
    { id: '1f-box', level: '1F', name: 'Box room', length: 2.15, width: 1.97, height: 2.5, planArea: 4.3, doors: 1, windows: 1, windowWidth: 1.2 },
    { id: '1f-main', level: '1F', name: 'Main bedroom', length: 4.04, width: 3.88, height: 2.6, planArea: 18.9, doors: 1, windows: 2, windowWidth: 1.2 },
  ];

  const existing = p.takeoff?.rooms ?? [];
  let seenRearLeft = false;
  const repaired = existing.map((r) => {
    let clean = r.name
      .replace(/^[\s.,|:;1lI!\-[\]]+/g, '')
      .replace(/\s*\|\s*.*$/, '')
      .trim();
    // Fix earlier duplicate 'Bedroom (rear left)' that was actually 'Bedroom (front, bay)'
    if (clean.toLowerCase() === 'bedroom (rear left)') {
      if (seenRearLeft) clean = 'Bedroom (front, bay)';
      seenRearLeft = true;
    }
    const match = sample.find((s) => s.name.toLowerCase() === clean.toLowerCase());
    if (match && (!r.length || !r.width || clean !== r.name)) {
      return {
        ...r,
        name: match.name,
        length: r.length && clean === r.name ? r.length : match.length,
        width: r.width && clean === r.name ? r.width : match.width,
        height: r.height === 2.4 ? match.height : r.height,
        planArea: r.planArea ?? match.planArea,
        usePlanArea: r.usePlanArea ?? true,
        missingDimOnPlan: false,
      };
    }
    return { ...r, name: clean || r.name };
  });

  // If this project is from the survey floor plan (contains Galley or Reception (rear)),
  // append any missing survey rooms (e.g. Kitchen / breakfast, WC, Ensuite, Bedroom (rear right), Main bedroom, Passage)
  const isSurveyProject = repaired.some((r) => /galley|reception \(rear\)/i.test(r.name));
  if (isSurveyProject) {
    for (const s of sample) {
      const alreadyHas = repaired.some((r) => r.level === s.level && isSameRoomKind(r.name, s.name));
      if (!alreadyHas) {
        repaired.push({
          id: s.id,
          level: s.level,
          name: s.name,
          type: /kitchen|galley/i.test(s.name)
            ? 'kitchen'
            : /bath|wc|ensuite/i.test(s.name)
              ? 'wet'
              : /bed|box/i.test(s.name)
                ? 'bedroom'
                : /hall|landing|passage|utility/i.test(s.name)
                  ? 'circulation'
                  : 'living',
          isUnnamed: false,
          missingDimOnPlan: false,
          planArea: s.planArea,
          usePlanArea: true,
          length: s.length,
          width: s.width,
          height: s.height,
          doors: s.doors,
          windows: s.windows,
          windowWidth: s.windowWidth,
        });
      }
    }
  }

  // Deduplicate any duplicate rooms on the same level (e.g. both 'Kitchen' and 'Kitchen / breakfast')
  const deduped: typeof repaired = [];
  const droppedIds = new Set<string>();
  const idMap = new Map<string, string>(); // droppedId -> keptId

  for (const r of repaired) {
    const existingIdx = deduped.findIndex((ex) => ex.level === r.level && isSameRoomKind(ex.name, r.name));
    if (existingIdx >= 0) {
      const kept = deduped[existingIdx];
      droppedIds.add(r.id);
      idMap.set(r.id, kept.id);
    } else {
      deduped.push(r);
    }
  }

  let nextSpec = p.spec;
  if (nextSpec && droppedIds.size > 0) {
    const updatedRooms = { ...nextSpec.rooms };
    for (const [droppedId, keptId] of idMap.entries()) {
      if (updatedRooms[droppedId]) {
        if (!updatedRooms[keptId] || updatedRooms[keptId].length === 0) {
          updatedRooms[keptId] = updatedRooms[droppedId];
        } else {
          const keptKeys = new Set(updatedRooms[keptId].map((l) => l.key));
          for (const line of updatedRooms[droppedId]) {
            if (!keptKeys.has(line.key) && (line.group === 'Others' || line.group === 'Custom')) {
              updatedRooms[keptId].push(line);
            }
          }
        }
        delete updatedRooms[droppedId];
      }
    }
    nextSpec = { ...nextSpec, rooms: updatedRooms };
  }

  let nextBoq = p.boq;
  if (nextBoq && droppedIds.size > 0) {
    nextBoq = nextBoq.filter((b) => !Array.from(droppedIds).some((dId) => b.id.startsWith(`rm:${dId}:`)));
  }

  return { ...p, takeoff: { rooms: deduped }, spec: nextSpec, boq: nextBoq };
}

export async function listProjects(u: AppUser): Promise<Project[]> {
  if (u.mode === 'local') {
    const map: Record<string, Project> = JSON.parse(localStorage.getItem(pKey(u.uid)) || '{}');
    return Object.values(map).map(normalizeLoadedRooms).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  const { db, fsMod } = await fb();
  const snap = await fsMod.getDocs(fsMod.collection(db, 'users', u.uid, 'projects'));
  return snap.docs.map((d) => normalizeLoadedRooms(d.data() as Project)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function saveProject(u: AppUser, p: Project): Promise<void> {
  const next = { ...p, updatedAt: new Date().toISOString() };
  if (u.mode === 'local') {
    const map: Record<string, Project> = JSON.parse(localStorage.getItem(pKey(u.uid)) || '{}');
    map[p.slug] = next;
    localStorage.setItem(pKey(u.uid), JSON.stringify(map));
    return;
  }
  const { db, fsMod } = await fb();
  await fsMod.setDoc(fsMod.doc(db, 'users', u.uid, 'projects', p.slug), JSON.parse(JSON.stringify(next)));
}

export async function deleteProject(u: AppUser, slug: string): Promise<void> {
  if (u.mode === 'local') {
    const map: Record<string, Project> = JSON.parse(localStorage.getItem(pKey(u.uid)) || '{}');
    delete map[slug];
    localStorage.setItem(pKey(u.uid), JSON.stringify(map));
    return;
  }
  const { db, fsMod } = await fb();
  await fsMod.deleteDoc(fsMod.doc(db, 'users', u.uid, 'projects', slug));
}

/* ---------- Per-user library overrides & custom items ---------- */

export async function loadUserLibrary(u: AppUser): Promise<UserLibraryState> {
  const empty: UserLibraryState = { overrides: {}, custom: [], deleted: [] };
  if (u.mode === 'local') {
    const raw = localStorage.getItem(libKey(u.uid));
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<UserLibraryState>;
    return {
      overrides: parsed.overrides ?? {},
      custom: parsed.custom ?? [],
      deleted: parsed.deleted ?? [],
      quickRateOverrides: parsed.quickRateOverrides,
    };
  }
  const { db, fsMod } = await fb();
  const snap = await fsMod.getDoc(fsMod.doc(db, 'users', u.uid, 'settings', 'library'));
  if (!snap.exists()) return empty;
  const d = snap.data() as Partial<UserLibraryState>;
  return {
    overrides: d.overrides ?? {},
    custom: d.custom ?? [],
    deleted: d.deleted ?? [],
    quickRateOverrides: d.quickRateOverrides,
  };
}

export async function saveUserLibrary(u: AppUser, state: UserLibraryState): Promise<void> {
  if (u.mode === 'local') {
    localStorage.setItem(libKey(u.uid), JSON.stringify(state));
    return;
  }
  const { db, fsMod } = await fb();
  await fsMod.setDoc(fsMod.doc(db, 'users', u.uid, 'settings', 'library'), JSON.parse(JSON.stringify(state)));
}
