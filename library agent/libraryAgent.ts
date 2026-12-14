// Library agent: master catalog + user custom items, retailer price-check links, JSON import/export.
import masterCatalog from './cost_catalog.json';
import type { Catalog, CatalogItem, Retailer } from '../project agent/types';

export const MASTER: Catalog = masterCatalog as unknown as Catalog;

/** Merge master catalog with user overrides (edited master prices) and user custom items, excluding deleted item IDs. */
export function mergeCatalog(
  master: Catalog,
  overrides: Record<string, Partial<CatalogItem>>,
  custom: CatalogItem[],
  deleted?: string[]
): Catalog {
  const delSet = new Set(deleted || []);
  delSet.add('cl-moist');
  const items = master.items
    .filter((i) => !delSet.has(i.id))
    .map((i) => ({ ...i, ...(overrides[i.id] ?? {}) }));
  const customItems = (custom || [])
    .filter(
      (c) =>
        !delSet.has(c.id) &&
        c.id !== 'cl-moist' &&
        !/bathroom.*kitchen.*paint|moisture-resistant paint/i.test(c.name)
    )
    .map((c) => ({ ...c, custom: true }));
  return { ...master, items: [...items, ...customItems] };
}

export function itemById(cat: Catalog, id: string | undefined): CatalogItem | undefined {
  if (!id) return undefined;
  return cat.items.find((i) => i.id === id) || (masterCatalog as unknown as Catalog).items.find((i) => i.id === id);
}

export function unitCost(i: Pick<CatalogItem, 'material' | 'labour'>): number {
  return (i.material || 0) + (i.labour || 0);
}

/** Split a new total unit cost into material/labour keeping the item's existing ratio. */
export function splitCost(total: number, material: number, labour: number): { material: number; labour: number } {
  const t = material + labour;
  const share = t > 0 ? material / t : 0.6;
  const m = Math.round(total * share * 100) / 100;
  return { material: m, labour: Math.round((total - m) * 100) / 100 };
}

export function retailerLinks(cat: Catalog, item: CatalogItem): { name: string; url: string }[] {
  const ids = item.retailers?.length ? item.retailers : cat.retailers.map((r) => r.id);
  const q = encodeURIComponent(item.searchTerm || item.name);
  return ids
    .map((id) => cat.retailers.find((r) => r.id === id))
    .filter((r): r is Retailer => !!r)
    .map((r) => ({ name: r.name, url: r.url.replace('{q}', q) }));
}

export function newCustomItem(partial: Partial<CatalogItem>): CatalogItem {
  return {
    id: 'custom-' + Math.random().toString(36).slice(2, 9),
    name: partial.name || 'New item',
    category: partial.category || 'Custom',
    unit: partial.unit || 'No.',
    material: partial.material ?? 0,
    labour: partial.labour ?? 0,
    custom: true,
    lastUpdated: new Date().toISOString().slice(0, 10),
  };
}

export const ROOM_ORDER: string[] = [
  'Kitchen',
  'Bathroom / En-suite / WC',
  'Living room / Reception',
  'Bedrooms',
  'Hallway & Stairs',
  'Whole house / Enabling',
  'Custom / Other items',
];

export function catalogMajorCategory(category: string): string {
  const c = category.toLowerCase().trim();
  if (c.includes('finish') || c.includes('floor') || c.includes('wall') || c.includes('ceiling') || c === 'finishes') {
    return 'Finishes';
  }
  if (c.includes('door') || c === 'doors') {
    return 'Doors';
  }
  if (c.includes('sanitary') || c === 'kitchen' || c.includes('fixture') || c.includes('bath')) {
    return 'Fixtures';
  }
  if (c.includes('worktop')) return 'Worktop';
  if (c.includes('unit') || c.includes('cabinet')) return 'Kitchen units';
  if (c.includes('light')) return 'Lighting';
  if (c.includes('heat') || c.includes('radiator')) return 'Heating';
  if (c.includes('service') || c.includes('rewire') || c.includes('repipe') || c.includes('gas') || c.includes('boiler')) return 'Services';
  if (c.includes('structure') || c.includes('envelope') || c.includes('roof')) return 'Structure & envelope';
  if (c.includes('internal') || c.includes('enabling') || c.includes('strip') || c.includes('skirt') || c.includes('waterproof') || c.includes('skip')) return 'Internal & enabling';
  if (c.includes('custom')) return 'Custom';
  return 'Others';
}

export function getRoomItemIds(catalog: Catalog): Record<string, Set<string>> {
  const map: Record<string, Set<string>> = {
    'Kitchen': new Set(),
    'Bathroom / En-suite / WC': new Set(),
    'Living room / Reception': new Set(),
    'Bedrooms': new Set(),
    'Hallway & Stairs': new Set(),
    'Whole house / Enabling': new Set(),
    'Custom / Other items': new Set(),
  };

  const tpl = catalog.roomTemplates || {};
  if (tpl.kitchen) {
    for (const arr of Object.values(tpl.kitchen)) {
      if (Array.isArray(arr)) arr.forEach((id) => map['Kitchen'].add(id));
    }
  }
  if (tpl.wet) {
    for (const arr of Object.values(tpl.wet)) {
      if (Array.isArray(arr)) arr.forEach((id) => map['Bathroom / En-suite / WC'].add(id));
    }
  }
  if (tpl.living) {
    for (const arr of Object.values(tpl.living)) {
      if (Array.isArray(arr)) arr.forEach((id) => map['Living room / Reception'].add(id));
    }
  }
  if (tpl.bedroom) {
    for (const arr of Object.values(tpl.bedroom)) {
      if (Array.isArray(arr)) arr.forEach((id) => map['Bedrooms'].add(id));
    }
  }
  if (tpl.circulation) {
    for (const arr of Object.values(tpl.circulation)) {
      if (Array.isArray(arr)) arr.forEach((id) => map['Hallway & Stairs'].add(id));
    }
  }
  if (catalog.wholeHouse) {
    for (const w of catalog.wholeHouse) {
      map['Whole house / Enabling'].add(w.itemId);
    }
  }

  const allKnown = new Set<string>();
  Object.values(map).forEach((s) => s.forEach((id) => allKnown.add(id)));
  for (const it of catalog.items) {
    if (!allKnown.has(it.id)) {
      map['Custom / Other items'].add(it.id);
    }
  }

  return map;
}

/** Full library as one JSON document (master + overrides + custom). */
export function exportLibraryJson(cat: Catalog): string {
  return JSON.stringify({ ...cat, meta: { ...cat.meta, exportedAt: new Date().toISOString() } }, null, 2);
}

/** Parse an uploaded library JSON. Returns custom items and price overrides relative to master. */
export function importLibraryJson(
  text: string,
  master: Catalog
): { overrides: Record<string, Partial<CatalogItem>>; custom: CatalogItem[]; deleted?: string[] } {
  const data = JSON.parse(text) as Partial<Catalog> & { deleted?: string[] };
  if (!Array.isArray(data.items)) throw new Error('Invalid library file: missing "items" array');
  const overrides: Record<string, Partial<CatalogItem>> = {};
  const custom: CatalogItem[] = [];
  const importedIds = new Set(data.items.map((x) => x?.id).filter(Boolean));
  const deleted: string[] = Array.isArray(data.deleted)
    ? data.deleted
    : master.items.filter((m) => !importedIds.has(m.id)).map((m) => m.id);

  for (const it of data.items) {
    if (typeof it?.id !== 'string') continue;
    const m = master.items.find((x) => x.id === it.id);
    if (m) {
      if (m.material !== it.material || m.labour !== it.labour || m.name !== it.name)
        overrides[it.id] = { material: Number(it.material) || 0, labour: Number(it.labour) || 0, name: it.name, lastUpdated: it.lastUpdated };
    } else custom.push({ ...newCustomItem(it), ...it, custom: true });
  }
  return { overrides, custom, deleted };
}
