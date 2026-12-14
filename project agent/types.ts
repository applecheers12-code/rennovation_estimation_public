// Shared data contracts between the Design, Library, Project and UI agents.

export type Level = string; // "GF", "1F", "2F", "B" …
export type RoomType = 'living' | 'bedroom' | 'wet' | 'kitchen' | 'circulation';

export interface Presets {
  doorWidth: number;
  doorHeight: number;
  windowWidth: number;
  windowHeight: number;
  defaultCeilingHeight: number;
  contingencyPercent: number;
  vatPercent: number;
  vatEnabledByDefault: boolean;
  useNetWallArea: boolean;
}

export interface CatalogItem {
  id: string;
  name: string;
  category: string;
  unit: string;
  material: number; // £ per unit, excl. VAT
  labour: number; // £ per unit, excl. VAT
  searchTerm?: string;
  retailers?: string[];
  custom?: boolean;
  source?: string;
  lastUpdated?: string;
}

export interface QuickRate { id: string; name: string; ratePerM2: number; definition: string }
export interface Retailer { id: string; name: string; url: string }

export interface RoomTemplate {
  Floor: string[];
  Walls: string[];
  Ceiling: string[];
  Doors?: string[];
  Lighting: string[];
  Heating?: string[];
  Worktop?: string[];
  SplashPanel?: string[];
  KitchenUnits?: string[];
  Fixtures: string[];
  FixturesOnByDefault?: string[];
  Others?: string[];
}

export type QtyBasis = 'fixed' | 'floorArea' | 'windows' | 'doors' | 'perimeter' | 'windowArea' | 'externalWallArea' | 'externalWallPerimeter';
export interface WholeHouseDefault { itemId: string; qtyBasis: QtyBasis; defaultQty: number; defaultOn: boolean }

export interface Catalog {
  meta: Record<string, unknown>;
  presets: Presets;
  quickRates: QuickRate[];
  retailers: Retailer[];
  items: CatalogItem[];
  roomTemplates: Record<RoomType, RoomTemplate>;
  wholeHouse: WholeHouseDefault[];
}

/* ---------- Design agent output ---------- */
export interface RoomProjection {
  depth: number; // e.g., 0.35m chimney breast projection depth (adds 2*depth to perimeter)
  width: number; // e.g., 1.46m chimney breast width (deducts depth*width from floor area)
  label?: string;
}

export interface Room {
  id: string;
  level: Level;
  name: string;
  type: RoomType;
  isUnnamed: boolean;
  missingDimOnPlan: boolean;
  lowConfidence?: boolean;
  planArea?: number; // net area printed on plan (e.g., 11.0 m²)
  usePlanArea?: boolean; // when true, use printed net area instead of L*W - projections
  areaDiscrepancy?: boolean; // true when |L*W - planArea| / planArea > 15%
  projections?: RoomProjection[]; // chimney breasts / structural obstacles (orange/red callouts)
  length: number | null; // vertical span (m)
  width: number | null; // horizontal span (m)
  height: number; // ceiling height (m), auto-overridden by 'ceiling X.XX' on plan
  doors: number;
  windows: number;
  windowWidth: number;
  windowHeight?: number; // per-room window height (m), defaults to 1.5m
  passageWidth?: number; // open passage / walkthrough width (m)
  passageHeight?: number; // open passage / walkthrough height (m)
  note?: string;
}

export interface Takeoff { rooms: Room[] }

export interface RoomGeometry {
  calcArea: number; // L * W - projection area
  floorArea: number; // active floor area (planArea if usePlanArea, else calcArea)
  ceilingArea: number;
  projectionArea: number; // sum of depth * width for chimney breasts
  projectionReturn: number; // sum of 2 * depth for chimney breast side returns
  perimeter: number; // 2*(L+W) + projectionReturn
  grossWallArea: number;
  openingDeduction: number;
  netWallArea: number;
  discrepancyPct: number; // |L*W - planArea| / planArea * 100
}

/* ---------- Project agent ---------- */
export type SpecGroup = 'Finishes' | 'Worktop' | 'Lighting' | 'Fixtures' | 'Custom' | string;

export interface SpecLine {
  key: string;
  group: SpecGroup;
  element?: 'Floor' | 'Walls' | 'Ceiling' | 'Worktop' | 'Kitchen units' | 'Lighting';
  options?: string[]; // catalog ids selectable
  itemId?: string; // selected catalog id
  label: string;
  customDesc?: string; // custom description override from BoQ
  unit: string;
  qty: number;
  qtyAuto?: 'floor' | 'wall' | 'ceiling' | QtyBasis; // keeps qty linked to takeoff until edited
  material: number;
  labour: number;
  on: boolean;
  costEdited?: boolean;
  qtyEdited?: boolean;
}

export interface Spec {
  wholeHouse: SpecLine[];
  rooms: Record<string, SpecLine[]>; // roomId -> lines
}

export interface BoqLine {
  id: string;
  section: string; // "General / Whole house" or level
  room: string;
  category: string;
  description: string;
  qty: number;
  unit: string;
  materialRate: number;
  labourRate: number;
  edited?: boolean;
}

export interface Settings {
  contingencyPercent: number;
  vatEnabled: boolean;
  vatPercent: number;
  useNetWallArea: boolean;
  doorWidth: number;
  doorHeight: number;
  windowHeight: number;
  buildingHeightExcludeRoof?: number;
  buildingPerimeter?: number;
}

export type ShareAccessMode = 'edit' | 'view';

export interface ShareVersionSummary {
  version: number;
  savedBy: string;
  note?: string;
  savedAt: string;
}

export interface UserLibraryState {
  overrides: Record<string, Partial<CatalogItem>>;
  custom: CatalogItem[];
  deleted?: string[];
  quickRateOverrides?: Record<string, number>;
}

export interface Project {
  slug: string;
  address: string;
  mode: 'detailed' | 'quick';
  createdAt: string;
  updatedAt: string;
  quick?: { floorArea: number; rateId: string; ratePerM2: number };
  settings: Settings;
  takeoff: Takeoff;
  spec?: Spec;
  boq?: BoqLine[];
  planFiles?: { level: Level; name: string; url?: string }[];
  /** Present when this project has been published to or loaded from a cloud share link */
  shareId?: string;
  shareAccess?: ShareAccessMode;
  /** Latest synced cloud version number and timestamp for Projects-tab auto-sync */
  shareVersion?: number;
  shareUpdatedAt?: string;
}

export interface BoqTotals {
  sections: { section: string; material: number; labour: number; total: number }[];
  rooms: { room: string; section: string; total: number }[];
  material: number;
  labour: number;
  net: number;
  contingency: number;
  exVat: number;
  vat: number;
  grand: number;
}

export interface MaterialOccurrence {
  boqId: string;
  room: string;
  section: string;
  qty: number;
  unit: string;
  materialRate: number;
  labourRate: number;
  unitRate: number;
  materialCost: number;
  labourCost: number;
  totalCost: number;
}

export interface AggregatedMaterial {
  key: string;
  name: string;
  element?: string;
  category: string;
  unit: string;
  totalQty: number;
  materialRate: number;
  labourRate: number;
  unitRate: number;
  materialCost: number;
  labourCost: number;
  totalCost: number;
  roomCount: number;
  occurrences: MaterialOccurrence[];
}

