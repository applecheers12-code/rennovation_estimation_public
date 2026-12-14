// Project agent: address slug isolation, room geometry, specification builder, BoQ calculation & totals.
import { itemById, splitCost } from '../library agent/libraryAgent';
import type {
  AggregatedMaterial,
  BoqLine,
  BoqTotals,
  Catalog,
  MaterialOccurrence,
  Project,
  QtyBasis,
  Room,
  RoomGeometry,
  RoomType,
  Settings,
  Spec,
  SpecLine,
  Takeoff,
} from './types';

export function slugifyAddress(address: string, existing: string[] = []): string {
  const base =
    address
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48) || 'project';
  if (!existing.includes(base)) return base;
  let n = 2;
  while (existing.includes(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

export function defaultSettings(cat: Catalog): Settings {
  const p = cat.presets;
  return {
    contingencyPercent: p.contingencyPercent,
    vatEnabled: p.vatEnabledByDefault,
    vatPercent: p.vatPercent,
    useNetWallArea: p.useNetWallArea,
    doorWidth: p.doorWidth,
    doorHeight: p.doorHeight,
    windowHeight: p.windowHeight,
    buildingHeightExcludeRoof: undefined,
    buildingPerimeter: undefined,
  };
}

export function classifyRoom(name: string): RoomType {
  const s = name.toLowerCase();
  if (/kitchen|galley/.test(s)) return 'kitchen';
  if (/bath|wc|cloak|toilet|ensuite|en-suite|shower|wet/.test(s)) return 'wet';
  if (/bed|box room|nursery|dressing/.test(s)) return 'bedroom';
  if (/hall|landing|stairs|passage|corridor|porch|lobby|utility|boot/.test(s)) return 'circulation';
  return 'living';
}

export function roomGeometry(r: Room, s: Settings): RoomGeometry {
  const L = r.length ?? 0;
  const W = r.width ?? 0;
  const H = r.height || 2.4;

  // Chimney breast / structural projections (orange/red callouts: depth x width)
  const projs = r.projections ?? [];
  const projectionArea = round(projs.reduce((sum, p) => sum + (p.depth || 0) * (p.width || 0), 0));
  const projectionReturn = round(projs.reduce((sum, p) => sum + 2 * (p.depth || 0), 0));

  const rawRect = L && W ? L * W : 0;
  const calcArea = round(rawRect ? Math.max(0, rawRect - projectionArea) : r.planArea ?? 0);
  const floor = round(r.usePlanArea && r.planArea ? r.planArea : calcArea || r.planArea || 0);

  const discrepancyPct =
    rawRect && r.planArea ? round((Math.abs(rawRect - r.planArea) / r.planArea) * 100) : 0;

  const basePerim = L && W ? 2 * (L + W) : floor ? 4 * Math.sqrt(floor) : 0;
  const perim = round(basePerim + projectionReturn);
  const gross = round(perim * H);
  const doorArea = s.doorWidth * s.doorHeight;
  const winH = r.windowHeight ?? s.windowHeight ?? 1.5;
  const winArea = (r.windowWidth || 1.2) * winH;
  const passageArea = (r.passageWidth || 0) * (r.passageHeight || 0);
  const ded = round((r.doors || 0) * doorArea + (r.windows || 0) * winArea + passageArea);
  const net = round(Math.max(0, gross - ded));

  return {
    calcArea,
    floorArea: floor,
    ceilingArea: floor,
    projectionArea,
    projectionReturn,
    perimeter: perim,
    grossWallArea: gross,
    openingDeduction: ded,
    netWallArea: net,
    discrepancyPct,
  };
}

export function houseTotals(t: Takeoff, s: Settings) {
  let floorArea = 0,
    perimeter = 0,
    doors = 0,
    windows = 0,
    windowArea = 0;
  for (const r of t.rooms) {
    const g = roomGeometry(r, s);
    floorArea += g.floorArea;
    perimeter += g.perimeter;
    doors += r.doors || 0;
    windows += r.windows || 0;
    const winH = r.windowHeight ?? s.windowHeight ?? 1.5;
    const singleWinArea = (r.windowWidth || 1.2) * winH;
    windowArea += (r.windows || 0) * singleWinArea;
  }

  const bldgH = s.buildingHeightExcludeRoof;
  const bldgPerim = s.buildingPerimeter;
  // Standard terrace house pitch roof (45 degrees):
  // Frontage W ~ 5.5m. With 45 degree pitch, rise = W/2, gable triangle area for 2 gables = 2 * (1/2 * W * W/2) = W^2 / 2 = 15.1 m²
  const frontageW = 5.5;
  const pitchRoofGableArea = round((frontageW * frontageW) / 2);
  let externalWallArea = 0;
  if (bldgH && bldgH > 0) {
    const effectivePerimeter = bldgPerim && bldgPerim > 0 ? bldgPerim : 20.0;
    externalWallArea = round(bldgH * effectivePerimeter + pitchRoofGableArea);
  }

  return {
    floorArea: round(floorArea),
    perimeter: round(perimeter),
    doors,
    windows,
    windowArea: round(windowArea),
    externalWallArea,
    externalWallPerimeter: bldgPerim && bldgPerim > 0 ? bldgPerim : 0,
  };
}

function basisQty(b: QtyBasis, totals: ReturnType<typeof houseTotals>, fallback: number): number {
  if (b === 'floorArea') return totals.floorArea || fallback || 95;
  if (b === 'perimeter') return totals.perimeter || fallback || 100;
  if (b === 'doors') return totals.doors || fallback || 8;
  if (b === 'windows' || b === 'windowArea') {
    return totals.windowArea !== undefined ? totals.windowArea : (totals.windows || fallback || 8);
  }
  if (b === 'externalWallArea') {
    return totals.externalWallArea || fallback || 0;
  }
  if (b === 'externalWallPerimeter') {
    return totals.externalWallPerimeter || fallback || 0;
  }
  return fallback || 1;
}

export function buildSpecForRoom(r: Room, s: Settings, cat: Catalog, prev?: SpecLine[]): SpecLine[] {
  const tpl = cat.roomTemplates[r.type] || cat.roomTemplates.living;
  const g = roomGeometry(r, s);
  const wallArea = s.useNetWallArea ? g.netWallArea : g.grossWallArea;
  const keep = (key: string) => prev?.find((l) => l.key === key);

  const lines: SpecLine[] = [];
  const finish = (el: 'Floor' | 'Walls' | 'Ceiling', area: number, auto: 'floor' | 'wall' | 'ceiling') => {
    const opts = tpl[el];
    const old = keep(el);
    const id = old?.itemId && opts.includes(old.itemId) ? old.itemId : opts[0];
    const it = itemById(cat, id)!;

    const OLD_FINISH_PRESETS: Record<string, number> = {
      'fl-oak': 70,
      'fl-tile': 85,
      'wl-fulltile': 90,
      'wl-halftile': 55,
    };
    const hadOldDefault = old && Math.round(old.material + old.labour) === OLD_FINISH_PRESETS[id];
    const isCustomEdited = Boolean(old?.costEdited && !hadOldDefault);

    lines.push({
      key: el,
      group: 'Finishes',
      element: el,
      options: opts,
      itemId: id,
      label: el,
      customDesc: old?.customDesc,
      unit: old?.unit || 'm²',
      qty: old && !old.qtyAuto ? old.qty : area,
      qtyAuto: old && !old.qtyAuto ? undefined : auto,
      material: isCustomEdited && old ? old.material : it.material,
      labour: isCustomEdited && old ? old.labour : it.labour,
      on: old ? old.on : false,
      costEdited: isCustomEdited,
    });
  };
  finish('Floor', g.floorArea, 'floor');
  finish('Walls', wallArea, 'wall');
  finish('Ceiling', g.ceilingArea, 'ceiling');

  // Doors (New internal door for each room)
  const doorId = 'dr-internal';
  const doorItem = itemById(cat, doorId) || itemById(cat, 'wh-intdoor');
  if (doorItem) {
    const old =
      keep(doorId) ||
      keep('wh-intdoor') ||
      keep('door') ||
      prev?.find((l) => l.group === 'Doors' || l.itemId === doorId || l.itemId === 'wh-intdoor' || l.label === 'New internal door');
    const doorCount = r.doors !== undefined && r.doors !== null ? r.doors : 1;
    const isUserEditedQty = Boolean(old?.qtyEdited);
    const resolvedQty = isUserEditedQty && old ? old.qty : doorCount;
    const isCustomEdited = Boolean(old?.costEdited);
    lines.push({
      key: doorId,
      group: 'Doors',
      itemId: doorItem.id,
      label: old?.label || doorItem.name,
      unit: old?.unit || doorItem.unit,
      qty: resolvedQty,
      qtyAuto: isUserEditedQty ? undefined : 'doors',
      qtyEdited: isUserEditedQty,
      material: isCustomEdited && old ? old.material : doorItem.material,
      labour: isCustomEdited && old ? old.labour : doorItem.labour,
      on: old ? old.on : false,
      costEdited: isCustomEdited,
    });
  }

  if (tpl.Worktop?.length) {
    const old = keep('Worktop');
    const id = old?.itemId && tpl.Worktop.includes(old.itemId) ? old.itemId : tpl.Worktop[0];
    const it = itemById(cat, id)!;
    lines.push({
      key: 'Worktop',
      group: 'Worktop',
      element: 'Worktop',
      options: tpl.Worktop,
      itemId: id,
      label: 'Worktop',
      customDesc: old?.customDesc,
      unit: old?.unit || 'm²',
      qty: old ? old.qty : round(Math.max(2, g.floorArea * 0.35)),
      material: old?.costEdited ? old.material : it.material,
      labour: old?.costEdited ? old.labour : it.labour,
      on: old ? old.on : false,
      costEdited: old?.costEdited,
    });

    const splashId = tpl.SplashPanel?.[0] ?? 'kt-splash';
    const splashItem = itemById(cat, splashId);
    if (splashItem) {
      const oldSplash = keep('SplashPanel') || keep(splashId) || prev?.find((l) => l.key === 'SplashPanel' || l.itemId === splashId);
      const hadOldPreset = oldSplash && Math.round(oldSplash.material + oldSplash.labour) === 90;
      const isCustomEdited = Boolean(oldSplash?.costEdited && !hadOldPreset);
      const defaultSplashQty = round(Math.max(1, g.floorArea * 0.25));
      lines.push({
        key: 'SplashPanel',
        group: 'Worktop',
        itemId: splashId,
        label: oldSplash?.label || splashItem.name,
        unit: oldSplash?.unit || splashItem.unit,
        qty: oldSplash ? oldSplash.qty : defaultSplashQty,
        material: isCustomEdited && oldSplash ? oldSplash.material : splashItem.material,
        labour: isCustomEdited && oldSplash ? oldSplash.labour : splashItem.labour,
        on: oldSplash ? oldSplash.on : false,
        costEdited: isCustomEdited,
      });
    }
  }

  if (tpl.KitchenUnits?.length) {
    const old = keep('KitchenUnits');
    const id = old?.itemId && tpl.KitchenUnits.includes(old.itemId) ? old.itemId : tpl.KitchenUnits[1] ?? tpl.KitchenUnits[0];
    const it = itemById(cat, id)!;
    const defaultLength = round(Math.max(2.4, (r.length || 3) + (r.width || 2.5) - 1.5));
    lines.push({
      key: 'KitchenUnits',
      group: 'Kitchen units',
      element: 'Kitchen units',
      options: tpl.KitchenUnits,
      itemId: id,
      label: 'Kitchen units',
      customDesc: old?.customDesc,
      unit: old?.unit || it.unit,
      qty: old ? old.qty : defaultLength,
      material: old?.costEdited ? old.material : it.material,
      labour: old?.costEdited ? old.labour : it.labour,
      on: old ? old.on : false,
      costEdited: old?.costEdited,
    });
  }

  // Lighting (keep existing lighting rows if any, else seed 1 unticked row)
  const prevLights = prev?.filter((l) => l.group === 'Lighting') ?? [];
  if (prevLights.length) lines.push(...prevLights);
  else {
    const id = tpl.Lighting[0];
    const it = itemById(cat, id)!;
    const defaultCount = r.type === 'wet' ? (g.floorArea < 3 ? 1 : 3) : Math.max(1, Math.round(g.floorArea / 3.5));
    lines.push({
      key: 'light-0',
      group: 'Lighting',
      element: 'Lighting',
      options: tpl.Lighting,
      itemId: id,
      label: 'Lighting',
      unit: 'No.',
      qty: defaultCount,
      material: it.material,
      labour: it.labour,
      on: false,
    });
  }

  // Heating (radiator for each room except bathroom)
  const isBathroom = /bath|ensuite|en-suite|shower/i.test(r.name) || (r.type === 'wet' && /bath|ensuite/i.test(r.name));
  if (!isBathroom) {
    const radId = 'ht-radiator';
    const it = itemById(cat, radId);
    if (it) {
      const old = keep(radId) || keep('radiator') || prev?.find((l) => l.group === 'Heating' || l.itemId === radId);
      const hadOldDefault = old && Math.round(old.material + old.labour) === 350;
      const isCustomEdited = Boolean(old?.costEdited && !hadOldDefault);
      lines.push({
        key: radId,
        group: 'Heating',
        itemId: radId,
        label: old?.label || it.name,
        unit: old?.unit || it.unit,
        qty: old ? old.qty : 1,
        material: isCustomEdited && old ? old.material : it.material,
        labour: isCustomEdited && old ? old.labour : it.labour,
        on: old ? old.on : false,
        costEdited: isCustomEdited,
      });
    }
  }

  // Fixtures
  const isFullBath = /bath|ensuite|en-suite|shower/i.test(r.name);
  const OLD_PRESET_TOTALS: Record<string, number> = {
    'fx-wc': 600,
    'fx-basin': 350,
    'fx-mirror': 180,
    'fx-bath': 650,
    'fx-towel': 280,
  };

  for (const fxId of tpl.Fixtures) {
    const it = itemById(cat, fxId);
    if (!it) continue;
    const old = keep(fxId);
    const hadOldDefault = old && Math.round(old.material + old.labour) === OLD_PRESET_TOTALS[fxId];
    const isCustomEdited = Boolean(old?.costEdited && !hadOldDefault);

    lines.push({
      key: fxId,
      group: 'Fixtures',
      itemId: fxId,
      label: old?.label || it.name,
      unit: old?.unit || it.unit,
      qty: old ? old.qty : fxId === 'fx-tap' && isFullBath ? 2 : 1,
      material: isCustomEdited && old ? old.material : it.material,
      labour: isCustomEdited && old ? old.labour : it.labour,
      on: old ? old.on : false,
      costEdited: isCustomEdited,
    });
  }

  // Others (e.g. San Fit installation fee, MEP installation fee, Kitchen cabinet installation fee, Kitchen MEP installation fee)
  const otherIds = tpl.Others ?? (r.type === 'wet' ? ['fx-santfit', 'fx-santfit-shower', 'fx-mep'] : r.type === 'kitchen' ? ['kt-install', 'kt-mep'] : []);
  for (const oId of otherIds) {
    const it = itemById(cat, oId);
    if (!it) continue;
    const old = keep(oId) || prev?.find((l) => l.itemId === oId);
    const hadOldSantfitPreset = oId === 'fx-santfit' && old && (old.label === 'San Fit installation fee' || old.label === 'Santfit installation fee' || Math.round(old.material + old.labour) === 2000);
    const isCustomEdited = Boolean(old?.costEdited && !hadOldSantfitPreset);
    const resolvedLabel = old?.label === 'Kitchen installation fee' || old?.label === 'San Fit installation fee' || old?.label === 'Santfit installation fee' ? it.name : old?.label || it.name;

    lines.push({
      key: oId,
      group: 'Others',
      itemId: oId,
      label: resolvedLabel,
      unit: old?.unit || it.unit,
      qty: old ? old.qty : 1,
      material: isCustomEdited && old ? old.material : it.material,
      labour: isCustomEdited && old ? old.labour : it.labour,
      on: old ? old.on : false,
      costEdited: isCustomEdited,
    });
  }

  // Custom / extra lines
  for (const c of prev?.filter((l) => l.group === 'Custom' || (l.group === 'Others' && !otherIds.includes(l.key) && !otherIds.includes(l.itemId || ''))) ?? []) {
    lines.push(c);
  }
  return lines;
}

export function isOmittedWholeHouseLine(l: { key?: string; itemId?: string; label?: string }): boolean {
  const k = (l.key || '').toLowerCase();
  const id = (l.itemId || '').toLowerCase();
  const rawLbl = (l.label || '').toLowerCase();
  const normLbl = rawLbl.replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();

  // 1. San Fit / Bathroom installation fee in whole house
  if (
    k === 'wh-santfit' ||
    k === 'wh-sanfit' ||
    id === 'wh-santfit' ||
    id === 'wh-sanfit' ||
    k === 'fx-santfit' ||
    id === 'fx-santfit' ||
    k === 'fx-santfit-shower' ||
    id === 'fx-santfit-shower' ||
    normLbl.includes('san fit') ||
    normLbl.includes('santfit') ||
    normLbl.includes('bathroom installation fee') ||
    normLbl.includes('bathroom w/ shower installation fee')
  ) {
    return true;
  }

  // 2. MEP installation fee in whole house
  if (
    k === 'wh-mep' ||
    id === 'wh-mep' ||
    k === 'fx-mep' ||
    id === 'fx-mep' ||
    k === 'kt-mep' ||
    id === 'kt-mep' ||
    normLbl.includes('mep installation fee') ||
    normLbl === 'mep installation fee' ||
    normLbl === 'bathroom mep installation fee' ||
    normLbl === 'kitchen mep installation fee'
  ) {
    return true;
  }

  // 3. Kitchen cabinet installation fee in whole house
  if (
    k === 'wh-ktinstall' ||
    id === 'wh-ktinstall' ||
    k === 'kt-install' ||
    id === 'kt-install' ||
    normLbl.includes('kitchen cabinet installation fee') ||
    normLbl.includes('kitchen installation fee')
  ) {
    return true;
  }

  // 4. Replaster walls & ceiling (re-skim) in whole house
  if (
    k === 'wh-reskim' ||
    id === 'wh-reskim' ||
    normLbl.includes('replaster walls') ||
    normLbl.includes('reskim') ||
    normLbl.includes('re-skim')
  ) {
    return true;
  }

  // 5. Waterproofing in whole house
  if (
    k === 'wh-waterproof' ||
    id === 'wh-waterproof' ||
    k === 'fx-waterproof' ||
    id === 'fx-waterproof' ||
    normLbl === 'waterproofing' ||
    normLbl.includes('waterproofing')
  ) {
    return true;
  }

  // 6. New ceiling (whole house)
  if (
    k === 'wh-ceilings' ||
    id === 'wh-ceilings' ||
    k === 'wh-ceiling' ||
    id === 'wh-ceiling' ||
    normLbl.includes('new ceilings') ||
    normLbl.includes('new ceiling')
  ) {
    return true;
  }

  // Legacy items previously omitted from whole house
  if (
    k === 'wh-heating' ||
    id === 'wh-heating' ||
    normLbl.includes('new heating system') ||
    k === 'wh-damp' ||
    id === 'wh-damp' ||
    normLbl.includes('damp proofing') ||
    k === 'wh-intdoors' ||
    id === 'wh-intdoors' ||
    k === 'wh-intdoor' ||
    id === 'wh-intdoor' ||
    normLbl === 'change all internal doors' ||
    normLbl === 'new internal door'
  ) {
    return true;
  }

  return false;
}

export function syncSpec(project: Project, cat: Catalog): Spec {
  const totals = houseTotals(project.takeoff, project.settings);
  const prev = project.spec;
  const wholeHouse: SpecLine[] = [];
  for (const w of cat.wholeHouse) {
    if (isOmittedWholeHouseLine(w)) continue;
    const it = itemById(cat, w.itemId);
    if (!it) continue;
    const old = prev?.wholeHouse.find((l) => l.key === w.itemId || l.itemId === w.itemId);
    const autoQty = basisQty(w.qtyBasis, totals, w.defaultQty);
    const hadOldSkipPreset = w.itemId === 'wh-skip' && old && (old.label === 'Skip hire & soft strip-out' || Math.round(old.material + old.labour) === 1050);
    const isCustomEdited = Boolean(old?.costEdited && !hadOldSkipPreset);
    const resolvedLabel =
      old?.label === 'Kitchen installation fee' ||
      old?.label === 'Skip hire & soft strip-out' ||
      old?.label === 'Knock down walls' ||
      old?.label === 'Boiler replacement only' ||
      old?.label === 'External wall re-plaster / render'
        ? it.name
        : old?.label || it.name;
    const isWindows = w.itemId === 'wh-windows';
    const isRewireOrRepipe = w.itemId === 'wh-rewire' || w.itemId === 'wh-repipe';
    const isExternalWall = w.itemId === 'wh-render';
    const isPerimBasis = w.qtyBasis === 'externalWallPerimeter';
    const hadOldUnit = (isWindows && old?.unit === 'No.') || (isRewireOrRepipe && old?.unit === 'm²');
    const resolvedUnit = isWindows || isRewireOrRepipe ? it.unit : old?.unit || it.unit;
    const isUserEditedQty = Boolean(old?.qtyEdited || (old && !old.qtyAuto && !hadOldUnit && !isExternalWall && !isPerimBasis));
    const resolvedQty = isUserEditedQty && old ? old.qty : autoQty;
    wholeHouse.push({
      key: w.itemId,
      group: it.category,
      itemId: w.itemId,
      label: resolvedLabel,
      unit: resolvedUnit,
      qty: resolvedQty,
      qtyAuto: isUserEditedQty ? undefined : w.qtyBasis,
      qtyEdited: isUserEditedQty,
      material: isCustomEdited && old ? old.material : it.material,
      labour: isCustomEdited && old ? old.labour : it.labour,
      on: old ? old.on : w.defaultOn,
      costEdited: isCustomEdited,
    });
  }

  const whKeys = new Set(wholeHouse.map((w) => w.key));
  for (const c of prev?.wholeHouse ?? []) {
    if (whKeys.has(c.key) || (c.itemId && whKeys.has(c.itemId))) continue;
    if (isOmittedWholeHouseLine(c)) continue;
    if (c.label?.toLowerCase() === 'new stud partition wall' && whKeys.has('wh-studwall')) continue;
    wholeHouse.push(c);
  }

  const rooms: Record<string, SpecLine[]> = {};
  for (const r of project.takeoff.rooms) rooms[r.id] = buildSpecForRoom(r, project.settings, cat, prev?.rooms[r.id]);
  return { wholeHouse, rooms };
}

export function setLineTotalUnitCost(line: SpecLine, newUnitCost: number): SpecLine {
  const s = splitCost(newUnitCost, line.material, line.labour);
  return { ...line, material: s.material, labour: s.labour, costEdited: true };
}

export function selectLineOption(line: SpecLine, itemId: string, cat: Catalog): SpecLine {
  const it = itemById(cat, itemId);
  if (!it) return line;
  return { ...line, itemId, material: it.material, labour: it.labour, costEdited: false, customDesc: undefined };
}

export function syncSpecFromBoq(project: Project, boqLines: BoqLine[], cat: Catalog): Spec {
  const base = syncSpec(project, cat);
  const boqById = new Map<string, BoqLine>();
  for (const b of boqLines) boqById.set(b.id, b);

  const applyToSpecLine = (l: SpecLine, b: BoqLine): SpecLine => {
    const next: SpecLine = { ...l, on: true };

    if (round(b.qty) !== round(l.qty)) {
      next.qty = b.qty;
      next.qtyAuto = undefined;
      next.qtyEdited = true;
    }

    if (b.unit !== l.unit) {
      next.unit = b.unit;
    }

    const oldRate = round(l.material + l.labour);
    const newRate = round(b.materialRate + b.labourRate);
    if (Math.abs(newRate - oldRate) > 0.001 || Math.abs(b.materialRate - l.material) > 0.001 || Math.abs(b.labourRate - l.labour) > 0.001) {
      next.material = b.materialRate;
      next.labour = b.labourRate;
      next.costEdited = true;
    }

    if (l.options?.length) {
      const prefix = l.element && l.element !== 'Lighting' ? `${l.element}: ` : '';
      const rawDesc = b.description.trim();
      const strippedDesc =
        prefix && rawDesc.toLowerCase().startsWith(prefix.toLowerCase())
          ? rawDesc.slice(prefix.length).trim()
          : rawDesc;

      const matchedOptId = l.options.find((optId) => {
        const it = itemById(cat, optId);
        return it && it.name.toLowerCase() === strippedDesc.toLowerCase();
      });

      if (matchedOptId) {
        if (matchedOptId !== l.itemId) {
          next.itemId = matchedOptId;
          const newIt = itemById(cat, matchedOptId)!;
          if (Math.abs(newRate - oldRate) <= 0.001) {
            next.material = newIt.material;
            next.labour = newIt.labour;
            next.costEdited = false;
          }
        }
        next.customDesc = undefined;
      } else {
        const curIt = l.itemId ? itemById(cat, l.itemId) : undefined;
        const defaultDesc = curIt ? (prefix ? `${prefix}${curIt.name}` : curIt.name) : l.label;
        next.customDesc = rawDesc !== defaultDesc ? rawDesc : undefined;
      }
    } else {
      if (b.description !== l.label) {
        next.label = b.description;
      }
    }

    return next;
  };

  const rooms: Record<string, SpecLine[]> = {};
  for (const r of project.takeoff.rooms) rooms[r.id] = [];
  const wholeHouse: SpecLine[] = [];
  const handledBoqIds = new Set<string>();

  const findRoomByName = (name: string) =>
    project.takeoff.rooms.find((r) => r.name.trim().toLowerCase() === name.trim().toLowerCase());

  for (const l of base.wholeHouse) {
    if (isOmittedWholeHouseLine(l)) continue;
    const isCustom = l.group === 'Custom' || l.key.startsWith('custom-') || l.key.startsWith('manual:');
    const manualId = `manual:${l.key.replace(/^custom-/, '')}`;
    const b = boqById.get(`wh:${l.key}`) ?? (isCustom ? boqById.get(manualId) : undefined);
    if (b) {
      handledBoqIds.add(b.id);
      const updated = applyToSpecLine(l, b);
      const targetRoom = isCustom ? findRoomByName(b.room) : undefined;
      if (targetRoom) {
        rooms[targetRoom.id].push({ ...updated, group: 'Others' });
      } else {
        wholeHouse.push(updated);
      }
    } else {
      if (isCustom) continue;
      wholeHouse.push(l.on && l.qty > 0 ? { ...l, on: false } : l);
    }
  }

  for (const r of project.takeoff.rooms) {
    for (const l of base.rooms[r.id] ?? []) {
      const isCustom = l.group === 'Custom' || l.key.startsWith('custom-') || l.key.startsWith('manual:');
      const manualId = `manual:${l.key.replace(/^custom-/, '')}`;
      const b = boqById.get(`rm:${r.id}:${l.key}`) ?? (isCustom ? boqById.get(manualId) : undefined);
      if (b) {
        handledBoqIds.add(b.id);
        const updated = applyToSpecLine(l, b);
        if (isCustom && b.room.trim().toLowerCase() !== r.name.trim().toLowerCase()) {
          const otherRoom = findRoomByName(b.room);
          if (otherRoom) {
            rooms[otherRoom.id].push({ ...updated, group: 'Others' });
          } else {
            wholeHouse.push({ ...updated, group: 'Custom' });
          }
        } else {
          rooms[r.id].push(updated);
        }
      } else {
        if (isCustom) continue;
        rooms[r.id].push(l.on && l.qty > 0 ? { ...l, on: false } : l);
      }
    }
  }

  for (const b of boqLines) {
    if (handledBoqIds.has(b.id) || !b.id.startsWith('manual:')) continue;
    const customKey = `custom-${b.id.replace(/^manual:/, '')}`;
    const matchedRoom = findRoomByName(b.room);
    const specLine: SpecLine = {
      key: customKey,
      group: matchedRoom ? 'Others' : 'Custom',
      label: b.description,
      unit: b.unit,
      qty: b.qty,
      material: b.materialRate,
      labour: b.labourRate,
      on: true,
      costEdited: true,
    };
    if (matchedRoom) {
      rooms[matchedRoom.id].push(specLine);
    } else {
      if (!isOmittedWholeHouseLine(specLine)) {
        wholeHouse.push(specLine);
      }
    }
  }

  return { wholeHouse, rooms };
}

export function generateBoq(project: Project, cat: Catalog): BoqLine[] {
  const spec = project.spec ?? syncSpec(project, cat);
  const prevById = new Map((project.boq ?? []).map((b) => [b.id, b]));
  const out: BoqLine[] = [];
  const emittedCustomKeys = new Set<string>();

  const push = (id: string, section: string, room: string, l: SpecLine) => {
    if (!l.on || !l.qty) return;
    if (l.key.startsWith('custom-')) emittedCustomKeys.add(l.key);
    const old = prevById.get(id);
    const optName = l.options && l.itemId ? itemById(cat, l.itemId)?.name : undefined;
    const defaultDesc = optName ? (l.element && l.element !== 'Lighting' ? `${l.element}: ${optName}` : optName) : l.label;
    const desc = l.customDesc || defaultDesc;
    out.push({
      id,
      section,
      room,
      category: String(l.group),
      description: desc,
      qty: round(l.qty),
      unit: l.unit,
      materialRate: l.material,
      labourRate: l.labour,
      edited: Boolean(l.costEdited || l.customDesc || old?.edited),
    });
  };

  for (const l of spec.wholeHouse) {
    if (isOmittedWholeHouseLine(l)) continue;
    push(`wh:${l.key}`, 'General / Whole house', 'Whole house', l);
  }
  for (const r of project.takeoff.rooms) {
    const sec = levelLabel(r.level);
    for (const l of spec.rooms[r.id] ?? []) push(`rm:${r.id}:${l.key}`, sec, r.name, l);
  }
  for (const b of project.boq ?? []) {
    if (b.id.startsWith('manual:')) {
      const customKey = `custom-${b.id.replace(/^manual:/, '')}`;
      if (!emittedCustomKeys.has(customKey)) {
        if (b.section.toLowerCase().includes('whole house') && isOmittedWholeHouseLine({ label: b.description })) {
          continue;
        }
        out.push(b);
      }
    }
  }
  return out;
}

export function computeBoqTotals(lines: BoqLine[], s: Settings): BoqTotals {
  const map = new Map<string, { section: string; material: number; labour: number; total: number }>();
  const roomMap = new Map<string, { room: string; section: string; total: number }>();
  let material = 0,
    labour = 0;
  for (const l of lines) {
    const m = l.qty * l.materialRate;
    const a = l.qty * l.labourRate;
    material += m;
    labour += a;
    const cur = map.get(l.section) ?? { section: l.section, material: 0, labour: 0, total: 0 };
    cur.material += m;
    cur.labour += a;
    cur.total += m + a;
    map.set(l.section, cur);

    const roomKey = `${l.section}:::${l.room}`;
    const rCur = roomMap.get(roomKey) ?? { room: l.room, section: l.section, total: 0 };
    rCur.total += m + a;
    roomMap.set(roomKey, rCur);
  }
  const net = material + labour;
  const contingency = net * ((s.contingencyPercent || 0) / 100);
  const exVat = net + contingency;
  const vat = s.vatEnabled ? exVat * ((s.vatPercent || 20) / 100) : 0;
  return {
    sections: [...map.values()].map((x) => ({ ...x, material: round(x.material), labour: round(x.labour), total: round(x.total) })),
    rooms: [...roomMap.values()].map((x) => ({ ...x, total: round(x.total) })),
    material: round(material),
    labour: round(labour),
    net: round(net),
    contingency: round(contingency),
    exVat: round(exVat),
    vat: round(vat),
    grand: round(exVat + vat),
  };
}

export const MATERIAL_CATEGORY_ORDER: string[] = [
  'Finishes',
  'Doors',
  'Structure & envelope',
  'Fixtures',
  'Worktop',
  'Kitchen units',
  'Lighting',
  'Heating',
  'Services',
  'Internal & enabling',
  'Others',
  'Custom',
];

export function categoryRank(cat: string): number {
  const idx = MATERIAL_CATEGORY_ORDER.findIndex((c) => c.toLowerCase() === cat.toLowerCase());
  return idx === -1 ? MATERIAL_CATEGORY_ORDER.length : idx;
}

export function aggregateMaterials(project: Project, cat: Catalog): AggregatedMaterial[] {
  const lines = project.boq ?? generateBoq(project, cat);
  const groups = new Map<string, AggregatedMaterial>();

  for (const l of lines) {
    if (!l.qty || l.qty <= 0) continue;

    let element: string | undefined;
    let rawName = l.description.trim();

    const prefixMatch = rawName.match(/^(Floor|Walls|Ceiling|Worktop|Kitchen units|Lighting):\s*(.+)$/i);
    if (prefixMatch) {
      element = prefixMatch[1].charAt(0).toUpperCase() + prefixMatch[1].slice(1).toLowerCase();
      if (element === 'Kitchen units') element = 'Kitchen units';
      rawName = prefixMatch[2].trim();
    } else if (l.id.includes(':Finishes-Floor') || l.id.includes(':floor')) {
      element = 'Floor';
    } else if (l.id.includes(':Finishes-Walls') || l.id.includes(':walls')) {
      element = 'Walls';
    } else if (l.id.includes(':Finishes-Ceiling') || l.id.includes(':ceiling')) {
      element = 'Ceiling';
    }

    // Ensure floor tiles and wall tiles are explicitly distinct and clearly named
    let displayName = rawName;
    if (element === 'Floor' && /^tile$/i.test(rawName)) {
      displayName = 'Floor tile';
    } else if (element === 'Walls' && /^tile$/i.test(rawName)) {
      displayName = 'Wall tile';
    }

    const groupKey = `${l.category.toLowerCase()}:::${(element || '').toLowerCase()}:::${displayName.toLowerCase()}:::${l.unit.toLowerCase()}`;
    const matCost = round(l.qty * l.materialRate);
    const labCost = round(l.qty * l.labourRate);
    const totCost = round(l.qty * (l.materialRate + l.labourRate));
    const unitRate = round(l.materialRate + l.labourRate);

    const occ: MaterialOccurrence = {
      boqId: l.id,
      room: l.room,
      section: l.section,
      qty: round(l.qty),
      unit: l.unit,
      materialRate: round(l.materialRate),
      labourRate: round(l.labourRate),
      unitRate,
      materialCost: matCost,
      labourCost: labCost,
      totalCost: totCost,
    };

    const existing = groups.get(groupKey);
    if (!existing) {
      groups.set(groupKey, {
        key: groupKey,
        name: displayName,
        element,
        category: l.category,
        unit: l.unit,
        totalQty: round(l.qty),
        materialRate: round(l.materialRate),
        labourRate: round(l.labourRate),
        unitRate,
        materialCost: matCost,
        labourCost: labCost,
        totalCost: totCost,
        roomCount: 1,
        occurrences: [occ],
      });
    } else {
      existing.totalQty = round(existing.totalQty + l.qty);
      existing.materialCost = round(existing.materialCost + matCost);
      existing.labourCost = round(existing.labourCost + labCost);
      existing.totalCost = round(existing.totalCost + totCost);
      existing.materialRate = existing.totalQty > 0 ? round(existing.materialCost / existing.totalQty) : existing.materialRate;
      existing.labourRate = existing.totalQty > 0 ? round(existing.labourCost / existing.totalQty) : existing.labourRate;
      existing.unitRate = existing.totalQty > 0 ? round(existing.totalCost / existing.totalQty) : existing.unitRate;
      existing.occurrences.push(occ);
      const uniqueRooms = new Set(existing.occurrences.map((o) => `${o.section}:::${o.room}`));
      existing.roomCount = uniqueRooms.size;
    }
  }

  return [...groups.values()].sort((a, b) => {
    const cDiff = categoryRank(a.category) - categoryRank(b.category);
    if (cDiff !== 0) return cDiff;
    return b.totalQty - a.totalQty;
  });
}

export function updateMaterialRate(
  project: Project,
  cat: Catalog,
  boqIds: string[],
  newRate: number,
  mode: 'combined' | 'materialOnly' | 'labourOnly' = 'combined',
): Project {
  const idSet = new Set(boqIds);
  const currentBoq = project.boq ?? generateBoq(project, cat);
  const safeRate = Math.max(0, Number.isFinite(newRate) ? newRate : 0);

  const nextBoq = currentBoq.map((l) => {
    if (!idSet.has(l.id)) return l;
    if (mode === 'materialOnly') {
      return {
        ...l,
        materialRate: round(safeRate),
        edited: true,
      };
    }
    if (mode === 'labourOnly') {
      return {
        ...l,
        labourRate: round(safeRate),
        edited: true,
      };
    }
    const s = splitCost(safeRate, l.materialRate, l.labourRate);
    return {
      ...l,
      materialRate: s.material,
      labourRate: s.labour,
      edited: true,
    };
  });

  const nextSpec = syncSpecFromBoq(project, nextBoq, cat);
  return { ...project, boq: nextBoq, spec: nextSpec };
}

export function applyLibraryRatesToProject(project: Project, cat: Catalog): Project {
  const refreshLine = (l: SpecLine): SpecLine => {
    if (!l.itemId) return l;
    const it = itemById(cat, l.itemId);
    if (!it) return l;
    return {
      ...l,
      label: l.options ? l.label : it.name,
      unit: it.unit,
      material: it.material,
      labour: it.labour,
      costEdited: false,
      customDesc: undefined,
    };
  };

  let clearedSpec: Spec | undefined;
  if (project.spec) {
    const rooms: Record<string, SpecLine[]> = {};
    for (const [rid, rLines] of Object.entries(project.spec.rooms)) {
      rooms[rid] = rLines.map(refreshLine);
    }
    clearedSpec = {
      wholeHouse: project.spec.wholeHouse.map(refreshLine),
      rooms,
    };
  }

  const nextQuick = project.quick
    ? {
        ...project.quick,
        ratePerM2: cat.quickRates.find((q) => q.id === project.quick?.rateId)?.ratePerM2 ?? project.quick.ratePerM2,
      }
    : undefined;

  const syncedSpec = syncSpec({ ...project, spec: clearedSpec, quick: nextQuick }, cat);
  const manualBoq = (project.boq ?? []).filter((b) => b.id.startsWith('manual:'));
  const nextBoq = generateBoq({ ...project, quick: nextQuick, spec: syncedSpec, boq: manualBoq }, cat);

  return {
    ...project,
    quick: nextQuick,
    spec: syncedSpec,
    boq: nextBoq,
  };
}

export function levelLabel(level: string): string {
  const m: Record<string, string> = { GF: 'Ground floor', '1F': 'First floor', '2F': 'Second floor', B: 'Basement', LOFT: 'Loft' };
  return m[level] || level;
}

export const round = (n: number) => Math.round((n || 0) * 100) / 100;
