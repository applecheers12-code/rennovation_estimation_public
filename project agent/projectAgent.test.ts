import { describe, expect, it } from 'vitest';
import { newBlankRoom, sampleHouseTakeoff, parseTokensToRooms } from '../Design agent/designAgent';
import { catalogMajorCategory, getRoomItemIds, itemById, MASTER, mergeCatalog, newCustomItem, ROOM_ORDER, splitCost } from '../library agent/libraryAgent';
import {
  aggregateMaterials,
  applyLibraryRatesToProject,
  computeBoqTotals,
  defaultSettings,
  generateBoq,
  houseTotals,
  levelLabel,
  roomGeometry,
  setLineTotalUnitCost,
  slugifyAddress,
  syncSpec,
  syncSpecFromBoq,
  updateMaterialRate,
} from './projectAgent';
import { isSameRoomKind, normalizeLoadedRooms } from './storage';
import {
  buildShareUrl,
  evaluateProjectSyncStatus,
  extractShareIdFromSearch,
  extractShareParamsFromSearch,
  generateShareId,
  hashPin,
  isLockedShare,
  isValidShareId,
  mergeSharedLibraryState,
  preparePlanFilesForShare,
  type LockedShareInfo,
  type SharedProjectRecord,
} from './shareClient';
import type { Project } from './types';

describe('Renovation Estimation Agent core engine', () => {
  it('generates unique isolated address slugs', () => {
    expect(slugifyAddress('10 Example Street, London')).toBe('10-example-street-london');
    expect(slugifyAddress('10 Example Street', ['10-example-street'])).toBe('10-example-street-2');
  });

  it('computes floor, wall and door/window deductions (door 2.1x0.9, window H=1.5)', () => {
    const s = defaultSettings(MASTER);
    expect(s.doorWidth).toBe(0.9);
    expect(s.doorHeight).toBe(2.1);
    expect(s.windowHeight).toBe(1.5);
    const g = roomGeometry(
      { id: '1', level: 'GF', name: 'Reception', type: 'living', isUnnamed: false, missingDimOnPlan: false, length: 4, width: 3, height: 2.5, doors: 1, windows: 1, windowWidth: 1.2 },
      s,
    );
    expect(g.floorArea).toBe(12);
    expect(g.grossWallArea).toBe(35); // 2*(4+3)*2.5
    expect(g.openingDeduction).toBe(3.69); // 1.89 door + 1.80 window
    expect(g.netWallArea).toBe(31.31);
  });

  it('has quick estimate presets £900 / £1,250 / £2,000 per m²', () => {
    expect(MASTER.quickRates.map((r) => r.ratePerM2)).toEqual([900, 1250, 2000]);
  });

  it('includes kitchen worktop options at £250, £500 and £1,000 per m² and lighting in every room', () => {
    const settings = defaultSettings(MASTER);
    const takeoff = sampleHouseTakeoff();
    const proj: Project = { slug: 'test', address: 'Test', mode: 'detailed', createdAt: '', updatedAt: '', settings, takeoff };
    const spec = syncSpec(proj, MASTER);
    for (const r of takeoff.rooms) {
      expect(spec.rooms[r.id].some((l) => l.group === 'Lighting')).toBe(true);
    }
    const kitchen = takeoff.rooms.find((r) => r.name.includes('Kitchen'))!;
    const wt = spec.rooms[kitchen.id].find((l) => l.key === 'Worktop')!;
    expect(wt.material + wt.labour).toBe(250);
    const rates = wt.options!.map((id) => {
      const it = MASTER.items.find((i) => i.id === id)!;
      return it.material + it.labour;
    });
    expect(rates).toEqual([250, 500, 1000]);

    const ku = spec.rooms[kitchen.id].find((l) => l.key === 'KitchenUnits')!;
    const kuRates = ku.options!.map((id) => {
      const it = MASTER.items.find((i) => i.id === id)!;
      return it.material + it.labour;
    });
    expect(kuRates).toEqual([300, 500, 700]);
  });

  it('calculates BoQ totals, 10% contingency and optional 20% VAT', () => {
    const settings = defaultSettings(MASTER);
    const takeoff = sampleHouseTakeoff();
    const proj: Project = { slug: 'test', address: 'Test', mode: 'detailed', createdAt: '', updatedAt: '', settings, takeoff };
    const initialSpec = syncSpec(proj, MASTER);
    // Simulate user ticking all whole-house and room items
    proj.spec = {
      wholeHouse: initialSpec.wholeHouse.map((l) => ({ ...l, on: true })),
      rooms: Object.fromEntries(
        Object.entries(initialSpec.rooms).map(([id, lines]) => [id, lines.map((l) => ({ ...l, on: true }))]),
      ),
    };
    const boq = generateBoq(proj, MASTER);
    const tNoVat = computeBoqTotals(boq, settings);
    expect(tNoVat.net).toBeCloseTo(tNoVat.material + tNoVat.labour, 1);
    expect(tNoVat.contingency).toBeCloseTo(tNoVat.net * 0.1, 1);
    expect(tNoVat.vat).toBe(0);
    expect(tNoVat.grand).toBeCloseTo(tNoVat.exVat, 1);
    expect(tNoVat.rooms.length).toBeGreaterThan(0);
    const sumRooms = tNoVat.rooms.reduce((s, r) => s + r.total, 0);
    expect(sumRooms).toBeCloseTo(tNoVat.net, 1);
    expect(tNoVat.rooms.some((r) => r.room === 'Whole house')).toBe(true);

    const tVat = computeBoqTotals(boq, { ...settings, vatEnabled: true });
    expect(tVat.vat).toBeCloseTo(tVat.exVat * 0.2, 1);
    expect(tVat.grand).toBeCloseTo(tVat.exVat * 1.2, 1);
  });

  it('preserves material/labour ratio when user edits a unit cost in Specification', () => {
    const s = splitCost(500, 120, 130);
    expect(s.material + s.labour).toBe(500);
    const line = setLineTotalUnitCost({ key: 'x', group: 'Custom', label: 'X', unit: 'm²', qty: 2, material: 100, labour: 100, on: true }, 300);
    expect(line.material + line.labour).toBe(300);
    expect(line.costEdited).toBe(true);
  });

  it('parses floor plan text tokens into rooms with ceiling heights, chimney breast projections and exterior rejection', () => {
    const rooms = parseTokensToRooms(
      [
        { text: '8.32', x: 10, y: 100, orientation: 'vertical', isExterior: true },
        { text: '.,| Bedroom (rear le', x: 100, y: 100 },
        { text: '11.0 m²', x: 100, y: 115 },
        { text: 'ceiling 2.50', x: 100, y: 130, color: 'orange' },
        { text: '3.55', x: 60, y: 100, orientation: 'vertical', color: 'grey' },
        { text: '3.09', x: 100, y: 160, orientation: 'horizontal', color: 'grey' },
        { text: '0.35', x: 45, y: 90, orientation: 'horizontal', color: 'orange' },
        { text: '1.46', x: 50, y: 105, orientation: 'vertical', color: 'orange' },
        { text: '0.69', x: 75, y: 55, orientation: 'horizontal', color: 'grey' },
      ],
      '1F',
    );
    expect(rooms).toHaveLength(1);
    expect(rooms[0].name).toBe('Bedroom (rear left)');
    expect(rooms[0].height).toBe(2.5);
    expect(rooms[0].length).toBe(3.55);
    expect(rooms[0].width).toBe(3.09);
    expect(rooms[0].projections).toEqual([{ depth: 0.35, width: 1.46, label: 'Chimney breast' }]);
    const g = roomGeometry(rooms[0], defaultSettings(MASTER));
    expect(g.projectionReturn).toBe(0.7); // 2 * 0.35m chimney return
    expect(g.perimeter).toBeCloseTo(2 * (3.55 + 3.09) + 0.7, 2);
  });

  it('extracts multiple rooms sitting on the same horizontal OCR scanline (including WC and Ensuite)', () => {
    const rooms = parseTokensToRooms(
      [
        { text: 'Galley   Kitchen / breakfast   WC', x: 300, y: 100, width: 500 },
        { text: 'Bedroom (rear right)   Ensuite', x: 450, y: 300, width: 300 },
      ],
      'GF',
    );
    expect(rooms.map((r) => r.name)).toEqual(['Galley', 'Kitchen / breakfast', 'WC', 'Bedroom (rear right)', 'Ensuite']);
  });

  it('provides bathroom fixture presets and extra items (WC £350, Basin £300, Mirror £150, Bath £550, Countertop £500, Cabinet £400, Extractor £35, Shower £450, Towel rail £250, Waterproofing £450, Bathroom installation fee £3500, MEP fee £1500) and auto-migrates old defaults', () => {
    const settings = defaultSettings(MASTER);
    const bathRoom = {
      id: 'bath-1',
      level: '1F',
      name: 'Bathroom',
      type: 'wet' as const,
      isUnnamed: false,
      missingDimOnPlan: false,
      length: 2.5,
      width: 2.0,
      height: 2.4,
      doors: 1,
      windows: 1,
      windowWidth: 1.2,
    };
    const proj: Project = { slug: 'test-bath', address: 'Bath Test', mode: 'detailed', createdAt: '', updatedAt: '', settings, takeoff: { rooms: [bathRoom] } };
    const spec = syncSpec(proj, MASTER);
    const fxLines = spec.rooms['bath-1'].filter((l) => l.group === 'Fixtures');

    const expectedPresets: Record<string, number> = {
      'fx-wc': 350,
      'fx-basin': 300,
      'fx-mirror': 150,
      'fx-bath': 550,
      'fx-tap': 120,
      'fx-shower': 450,
      'fx-towel': 250,
      'fx-countertop': 500,
      'fx-cabinet': 400,
      'fx-extractor': 35,
      'fx-waterproof': 450,
    };

    for (const [id, price] of Object.entries(expectedPresets)) {
      const line = fxLines.find((l) => l.itemId === id);
      expect(line, `Fixture ${id} should exist`).toBeDefined();
      expect(line!.material + line!.labour).toBe(price);
    }

    const otherLines = spec.rooms['bath-1'].filter((l) => l.group === 'Others');
    expect(otherLines.find((l) => l.itemId === 'fx-santfit')?.material! + otherLines.find((l) => l.itemId === 'fx-santfit')?.labour!).toBe(3500);
    expect(otherLines.find((l) => l.itemId === 'fx-santfit-shower')?.material! + otherLines.find((l) => l.itemId === 'fx-santfit-shower')?.labour!).toBe(4000);
    expect(otherLines.find((l) => l.itemId === 'fx-mep')?.material! + otherLines.find((l) => l.itemId === 'fx-mep')?.labour!).toBe(1500);

    // Check auto-migration from obsolete presets (600, 350, 180, 650, 280)
    const oldSpecProj: Project = {
      ...proj,
      spec: {
        wholeHouse: [],
        rooms: {
          'bath-1': [
            { key: 'fx-wc', group: 'Fixtures', itemId: 'fx-wc', label: 'WC', unit: 'No.', qty: 1, material: 365, labour: 235, on: true, costEdited: true },
            { key: 'fx-basin', group: 'Fixtures', itemId: 'fx-basin', label: 'Basin', unit: 'No.', qty: 1, material: 200, labour: 150, on: true, costEdited: true },
            { key: 'fx-mirror', group: 'Fixtures', itemId: 'fx-mirror', label: 'Mirror', unit: 'No.', qty: 1, material: 130, labour: 50, on: true, costEdited: true },
            { key: 'fx-bath', group: 'Fixtures', itemId: 'fx-bath', label: 'Bathtub', unit: 'No.', qty: 1, material: 400, labour: 250, on: true, costEdited: true },
            { key: 'fx-towel', group: 'Fixtures', itemId: 'fx-towel', label: 'Towel rail', unit: 'No.', qty: 1, material: 180, labour: 100, on: true, costEdited: true },
          ],
        },
      },
    };
    const migrated = syncSpec(oldSpecProj, MASTER);
    const mLines = migrated.rooms['bath-1'].filter((l) => l.group === 'Fixtures');
    expect(mLines.find((l) => l.itemId === 'fx-wc')!.material + mLines.find((l) => l.itemId === 'fx-wc')!.labour).toBe(350);
    expect(mLines.find((l) => l.itemId === 'fx-basin')!.material + mLines.find((l) => l.itemId === 'fx-basin')!.labour).toBe(300);
    expect(mLines.find((l) => l.itemId === 'fx-mirror')!.material + mLines.find((l) => l.itemId === 'fx-mirror')!.labour).toBe(150);
    expect(mLines.find((l) => l.itemId === 'fx-bath')!.material + mLines.find((l) => l.itemId === 'fx-bath')!.labour).toBe(550);
    expect(mLines.find((l) => l.itemId === 'fx-towel')!.material + mLines.find((l) => l.itemId === 'fx-towel')!.labour).toBe(250);
  });

  it('allows Radiator item (preset £200, input no. and cost) for each room except bathroom and auto-migrates old £350 default', () => {
    const settings = defaultSettings(MASTER);
    const rooms = [
      { id: 'r-rec', level: 'GF', name: 'Reception (front)', type: 'living' as const, isUnnamed: false, missingDimOnPlan: false, length: 4.0, width: 3.5, height: 2.5, doors: 1, windows: 1, windowWidth: 1.2 },
      { id: 'r-bed', level: '1F', name: 'Bedroom (rear left)', type: 'bedroom' as const, isUnnamed: false, missingDimOnPlan: false, length: 3.5, width: 3.0, height: 2.5, doors: 1, windows: 1, windowWidth: 1.2 },
      { id: 'r-kit', level: 'GF', name: 'Kitchen', type: 'kitchen' as const, isUnnamed: false, missingDimOnPlan: false, length: 3.0, width: 2.5, height: 2.5, doors: 1, windows: 1, windowWidth: 1.2 },
      { id: 'r-hall', level: 'GF', name: 'Hall & stairs', type: 'circulation' as const, isUnnamed: false, missingDimOnPlan: false, length: 3.7, width: 1.8, height: 2.5, doors: 2, windows: 0, windowWidth: 1.2 },
      { id: 'r-bath', level: '1F', name: 'Bathroom', type: 'wet' as const, isUnnamed: false, missingDimOnPlan: false, length: 2.5, width: 2.0, height: 2.5, doors: 1, windows: 1, windowWidth: 1.2 },
      { id: 'r-ens', level: '1F', name: 'Ensuite', type: 'wet' as const, isUnnamed: false, missingDimOnPlan: false, length: 2.0, width: 1.5, height: 2.5, doors: 1, windows: 1, windowWidth: 1.2 },
    ];
    const proj: Project = { slug: 'test-rad', address: 'Rad Test', mode: 'detailed', createdAt: '', updatedAt: '', settings, takeoff: { rooms } };
    const spec = syncSpec(proj, MASTER);

    // Non-bathroom rooms must have Radiator with preset £200 (unticked until user input)
    for (const id of ['r-rec', 'r-bed', 'r-kit', 'r-hall']) {
      const radLine = spec.rooms[id].find((l) => l.itemId === 'ht-radiator');
      expect(radLine, `Room ${id} should have a Radiator`).toBeDefined();
      expect(radLine!.group).toBe('Heating');
      expect(radLine!.label).toBe('Radiator');
      expect(radLine!.unit).toBe('No.');
      expect(radLine!.qty).toBe(1);
      expect(radLine!.material + radLine!.labour).toBe(200);
      expect(radLine!.on).toBe(false);
    }

    // Bathroom and Ensuite must NOT have Radiator
    for (const id of ['r-bath', 'r-ens']) {
      const radLine = spec.rooms[id].find((l) => l.itemId === 'ht-radiator');
      expect(radLine, `Bathroom room ${id} should NOT have a Radiator`).toBeUndefined();
    }

    // Test input no. and cost customization persistence
    const recLines = spec.rooms['r-rec'];
    const customRecLines = recLines.map((l) =>
      l.itemId === 'ht-radiator' ? { ...setLineTotalUnitCost(l, 400), qty: 2 } : l,
    );
    const updatedProj: Project = { ...proj, spec: { wholeHouse: spec.wholeHouse, rooms: { ...spec.rooms, 'r-rec': customRecLines } } };
    const resynced = syncSpec(updatedProj, MASTER);
    const updatedRad = resynced.rooms['r-rec'].find((l) => l.itemId === 'ht-radiator')!;
    expect(updatedRad.qty).toBe(2);
    expect(updatedRad.material + updatedRad.labour).toBe(400);
    expect(updatedRad.costEdited).toBe(true);

    // Test auto-migration from previous £350 default to new £200
    const oldRadProj: Project = {
      ...proj,
      spec: {
        wholeHouse: [],
        rooms: {
          'r-kit': [
            { key: 'ht-radiator', group: 'Heating', itemId: 'ht-radiator', label: 'Radiator', unit: 'No.', qty: 1, material: 200, labour: 150, on: true, costEdited: true },
          ],
        },
      },
    };
    const migratedRad = syncSpec(oldRadProj, MASTER);
    const mRad = migratedRad.rooms['r-kit'].find((l) => l.itemId === 'ht-radiator')!;
    expect(mRad.material + mRad.labour).toBe(200);
  });

  it('updates finishes rates (engineered wood £100, Tile £125, full height tile £125, half height tile+paint £70) and places Others section below fixtures', () => {
    const settings = defaultSettings(MASTER);
    const flOak = MASTER.items.find((i) => i.id === 'fl-oak')!;
    expect(flOak.material + flOak.labour).toBe(100);
    expect(flOak.name).toBe('Engineered wood flooring');

    const flTile = MASTER.items.find((i) => i.id === 'fl-tile')!;
    expect(flTile.material + flTile.labour).toBe(125);
    expect(flTile.name).toBe('Tile');

    const wlFull = MASTER.items.find((i) => i.id === 'wl-fulltile')!;
    expect(wlFull.material + wlFull.labour).toBe(125);

    const wlHalf = MASTER.items.find((i) => i.id === 'wl-halftile')!;
    expect(wlHalf.material + wlHalf.labour).toBe(70);

    const bath = { id: 'b1', level: '1F', name: 'Bathroom', type: 'wet' as const, isUnnamed: false, missingDimOnPlan: false, length: 2.5, width: 2, height: 2.5, doors: 1, windows: 1, windowWidth: 1.2 };
    const proj: Project = { slug: 'test-fin', address: 'Finishes Test', mode: 'detailed', createdAt: '', updatedAt: '', settings, takeoff: { rooms: [bath] } };
    const spec = syncSpec(proj, MASTER);

    const groups = spec.rooms['b1'].map((l) => l.group);
    const lastFixtureIdx = groups.lastIndexOf('Fixtures');
    const firstOthersIdx = groups.indexOf('Others');
    expect(lastFixtureIdx).toBeGreaterThan(-1);
    expect(firstOthersIdx).toBeGreaterThan(lastFixtureIdx); // Others is below Fixtures

    const santfit = spec.rooms['b1'].find((l) => l.itemId === 'fx-santfit')!;
    expect(santfit.group).toBe('Others');
    expect(santfit.label).toBe('Bathroom installation fee');
    expect(santfit.material + santfit.labour).toBe(3500);

    const mep = spec.rooms['b1'].find((l) => l.itemId === 'fx-mep')!;
    expect(mep.group).toBe('Others');
    expect(mep.material + mep.labour).toBe(1500);

    // Kitchen Others test: Kitchen cabinet installation fee (£2500) and Kitchen MEP installation fee (£1500)
    const kit = { id: 'k1', level: 'GF', name: 'Kitchen', type: 'kitchen' as const, isUnnamed: false, missingDimOnPlan: false, length: 3, width: 2.5, height: 2.5, doors: 1, windows: 1, windowWidth: 1.2 };
    const kitProj: Project = { slug: 'test-kit', address: 'Kitchen Test', mode: 'detailed', createdAt: '', updatedAt: '', settings, takeoff: { rooms: [kit] } };
    const kitSpec = syncSpec(kitProj, MASTER);
    const kitOthers = kitSpec.rooms['k1'].filter((l) => l.group === 'Others');
    expect(kitOthers).toHaveLength(2);
    expect(kitOthers[0].itemId).toBe('kt-install');
    expect(kitOthers[0].label).toBe('Kitchen cabinet installation fee');
    expect(kitOthers[0].material + kitOthers[0].labour).toBe(2500);
    expect(kitOthers[0].unit).toBe('item');

    expect(kitOthers[1].itemId).toBe('kt-mep');
    expect(kitOthers[1].label).toBe('Kitchen MEP installation fee');
    expect(kitOthers[1].material + kitOthers[1].labour).toBe(1500);
    expect(kitOthers[1].unit).toBe('item');

    // Test migration from 'Kitchen installation fee' to 'Kitchen cabinet installation fee'
    const oldKitProj: Project = {
      ...kitProj,
      spec: {
        wholeHouse: [],
        rooms: {
          k1: [
            { key: 'kt-install', group: 'Others', itemId: 'kt-install', label: 'Kitchen installation fee', unit: 'item', qty: 1, material: 0, labour: 2500, on: true },
          ],
        },
      },
    };
    const migratedKit = syncSpec(oldKitProj, MASTER);
    const mKitLine = migratedKit.rooms['k1'].find((l) => l.itemId === 'kt-install')!;
    expect(mKitLine.label).toBe('Kitchen cabinet installation fee');

    // Auto-migration test for rooms with obsolete finish defaults
    const oldBathProj: Project = {
      ...proj,
      spec: {
        wholeHouse: [],
        rooms: {
          b1: [
            { key: 'Walls', group: 'Finishes', element: 'Walls', options: ['wl-fulltile'], itemId: 'wl-fulltile', label: 'Walls', unit: 'm²', qty: 15, material: 35, labour: 55, on: true, costEdited: true },
            { key: 'Floor', group: 'Finishes', element: 'Floor', options: ['fl-tile'], itemId: 'fl-tile', label: 'Floor', unit: 'm²', qty: 5, material: 40, labour: 45, on: true, costEdited: true },
          ],
        },
      },
    };
    const migrated = syncSpec(oldBathProj, MASTER);
    const wallsLine = migrated.rooms['b1'].find((l) => l.key === 'Walls')!;
    expect(wallsLine.material + wallsLine.labour).toBe(125);
    const floorLine = migrated.rooms['b1'].find((l) => l.key === 'Floor')!;
    expect(floorLine.material + floorLine.labour).toBe(125);
  });

  it('updates specification when items in the bill of quantities are changed and saved', () => {
    const settings = defaultSettings(MASTER);
    const kitRoom = { id: 'k1', level: 'GF', name: 'Kitchen', type: 'kitchen' as const, isUnnamed: false, missingDimOnPlan: false, length: 4, width: 3, height: 2.5, doors: 1, windows: 1, windowWidth: 1.2 };
    const proj: Project = { slug: 'test-sync', address: 'Sync Test', mode: 'detailed', createdAt: '', updatedAt: '', settings, takeoff: { rooms: [kitRoom] } };
    const baseSpec = syncSpec(proj, MASTER);
    proj.spec = {
      ...baseSpec,
      rooms: {
        k1: baseSpec.rooms['k1'].map((l) => (l.key === 'Floor' ? { ...l, on: true } : l)),
      },
    };

    const boq = generateBoq(proj, MASTER);
    expect(boq.length).toBeGreaterThan(0);

    // 1. Edit a line's qty, rate and description in BoQ
    const editedBoq = boq.map((l) => {
      if (l.room === 'Kitchen' && l.category === 'Finishes' && l.description.includes('Floor')) {
        return { ...l, qty: 25, materialRate: 40, labourRate: 40, description: 'Floor: Premium Luxury Tiles', edited: true };
      }
      return l;
    });

    // 2. Add a manual line in BoQ under Kitchen
    editedBoq.push({
      id: 'manual:spotlights',
      section: 'Ground floor',
      room: 'Kitchen',
      category: 'Others',
      description: 'Extra dimmable spotlights',
      qty: 6,
      unit: 'No.',
      materialRate: 25,
      labourRate: 25,
      edited: true,
    });

    const syncedSpec = syncSpecFromBoq(proj, editedBoq, MASTER);

    // Verify the floor item in kitchen spec updated
    const floorSpec = syncedSpec.rooms['k1'].find((l) => l.key === 'Floor')!;
    expect(floorSpec.qty).toBe(25);
    expect(floorSpec.material + floorSpec.labour).toBe(80);
    expect(floorSpec.customDesc).toBe('Floor: Premium Luxury Tiles');
    expect(floorSpec.costEdited).toBe(true);

    // Verify the manual line was added to Kitchen spec under Others
    const extraSpec = syncedSpec.rooms['k1'].find((l) => l.label === 'Extra dimmable spotlights');
    expect(extraSpec).toBeDefined();
    expect(extraSpec!.group).toBe('Others');
    expect(extraSpec!.qty).toBe(6);
    expect(extraSpec!.unit).toBe('No.');
    expect(extraSpec!.material + extraSpec!.labour).toBe(50);
  });

  it('deduplicates duplicate kitchen rooms (e.g. Kitchen and Kitchen / breakfast) to ensure single kitchen display', () => {
    expect(isSameRoomKind('Kitchen', 'Kitchen / breakfast')).toBe(true);
    expect(isSameRoomKind('Kitchen', 'Galley')).toBe(false);
    expect(isSameRoomKind('Galley', 'Kitchen / breakfast')).toBe(false);
    expect(isSameRoomKind('WC', 'Cloakroom')).toBe(true);
    expect(isSameRoomKind('Ensuite', 'En-suite')).toBe(true);

    const settings = defaultSettings(MASTER);
    const rooms = [
      { id: '1', level: 'GF' as const, name: 'Galley', type: 'kitchen' as const, isUnnamed: false, missingDimOnPlan: false, length: 2.51, width: 2.1, height: 2.57, doors: 1, windows: 1, windowWidth: 1.2 },
      { id: '2', level: 'GF' as const, name: 'Kitchen', type: 'kitchen' as const, isUnnamed: false, missingDimOnPlan: false, length: 2.85, width: 2.76, height: 2.49, doors: 1, windows: 1, windowWidth: 1.2 },
      { id: 'gf-kitchen', level: 'GF' as const, name: 'Kitchen / breakfast', type: 'kitchen' as const, isUnnamed: false, missingDimOnPlan: false, length: 2.85, width: 2.76, height: 2.49, doors: 1, windows: 1, windowWidth: 1.2 },
    ];
    const proj: Project = { slug: 'test-dup', address: 'Dup Test', mode: 'detailed', createdAt: '', updatedAt: '', settings, takeoff: { rooms } };
    const normalized = normalizeLoadedRooms(proj);

    // Must have Galley and exactly ONE Kitchen (deduplicated)
    const nonGalleyKitchens = normalized.takeoff.rooms.filter((r) => /kitchen/i.test(r.name) && !/galley/i.test(r.name));
    expect(nonGalleyKitchens).toHaveLength(1);
    expect(nonGalleyKitchens[0].name).toBe('Kitchen');

    // When syncSpec runs on normalized project, kitchen appears only once
    const spec = syncSpec(normalized, MASTER);
    expect(spec.rooms[nonGalleyKitchens[0].id]).toBeDefined();
    expect(spec.rooms['gf-kitchen']).toBeUndefined();
  });

  it('separates Skip hire (£1,000) and Soft strip-out (£2,500) as individual whole house items', () => {
    const settings = defaultSettings(MASTER);
    const proj: Project = { slug: 'test-skip', address: 'Skip Test', mode: 'detailed', createdAt: '', updatedAt: '', settings, takeoff: { rooms: [] } };
    const spec = syncSpec(proj, MASTER);

    const skipLine = spec.wholeHouse.find((l) => l.itemId === 'wh-skip');
    expect(skipLine, 'Skip hire item must exist').toBeDefined();
    expect(skipLine!.label).toBe('Skip hire');
    expect(skipLine!.material + skipLine!.labour).toBe(1000);
    expect(skipLine!.unit).toBe('item');
    expect(skipLine!.on).toBe(false);

    const stripLine = spec.wholeHouse.find((l) => l.itemId === 'wh-stripout');
    expect(stripLine, 'Soft strip-out item must exist').toBeDefined();
    expect(stripLine!.label).toBe('Soft strip-out');
    expect(stripLine!.material + stripLine!.labour).toBe(2500);
    expect(stripLine!.unit).toBe('item');
    expect(stripLine!.on).toBe(false);

    // Test migration from combined "Skip hire & soft strip-out" (£1050)
    const oldProj: Project = {
      ...proj,
      spec: {
        wholeHouse: [
          { key: 'wh-skip', group: 'Internal & enabling', itemId: 'wh-skip', label: 'Skip hire & soft strip-out', unit: 'item', qty: 1, material: 450, labour: 600, on: true, costEdited: true },
        ],
        rooms: {},
      },
    };
    const migrated = syncSpec(oldProj, MASTER);
    const mSkip = migrated.wholeHouse.find((l) => l.itemId === 'wh-skip')!;
    expect(mSkip.label).toBe('Skip hire');
    expect(mSkip.material + mSkip.labour).toBe(1000);

    const mStrip = migrated.wholeHouse.find((l) => l.itemId === 'wh-stripout')!;
    expect(mStrip.label).toBe('Soft strip-out');
    expect(mStrip.material + mStrip.labour).toBe(2500);

    // Once user ticks both on, both appear as separate lines in BoQ
    const tickedWh = migrated.wholeHouse.map((l) =>
      l.itemId === 'wh-skip' || l.itemId === 'wh-stripout' ? { ...l, on: true } : l,
    );
    const boq = generateBoq({ ...oldProj, spec: { ...migrated, wholeHouse: tickedWh } }, MASTER);
    expect(boq.some((b) => b.id === 'wh:wh-skip' && b.description === 'Skip hire' && b.materialRate + b.labourRate === 1000)).toBe(true);
    expect(boq.some((b) => b.id === 'wh:wh-stripout' && b.description === 'Soft strip-out' && b.materialRate + b.labourRate === 2500)).toBe(true);
  });

  it('aggregates materials across rooms, keeps floor tiles and wall tiles separate, and provides material-only cost breakdown', () => {
    const settings = defaultSettings(MASTER);
    const proj: Project = {
      slug: 'test-materials',
      address: 'Materials Test',
      mode: 'detailed',
      createdAt: '',
      updatedAt: '',
      settings,
      takeoff: {
        rooms: [
          { id: 'r1', level: 'GF', name: 'Kitchen', type: 'kitchen', isUnnamed: false, missingDimOnPlan: false, length: 4, width: 3, height: 2.4, doors: 1, windows: 1, windowWidth: 1.2 },
          { id: 'r2', level: 'GF', name: 'Hall', type: 'circulation', isUnnamed: false, missingDimOnPlan: false, length: 5, width: 2, height: 2.4, doors: 1, windows: 0, windowWidth: 1.2 },
          { id: 'r3', level: '1F', name: 'Bathroom', type: 'wet', isUnnamed: false, missingDimOnPlan: false, length: 2.5, width: 2, height: 2.4, doors: 1, windows: 1, windowWidth: 1.0 },
        ],
      },
    };
    const spec = syncSpec(proj, MASTER);
    // Simulate user ticking finishes on Kitchen, Hall and Bathroom
    for (const rid of ['r1', 'r2']) {
      const fl = spec.rooms[rid].find((l) => l.element === 'Floor')!;
      fl.itemId = 'fl-lvt';
      fl.material = 33;
      fl.labour = 22;
      fl.on = true;
    }
    // Set Bathroom floor to fl-tile ("Tile", £125/m² -> material £55, labour £70) and walls to wl-fulltile (£125/m² -> material £50, labour £75)
    const bathFloor = spec.rooms['r3'].find((l) => l.element === 'Floor')!;
    bathFloor.itemId = 'fl-tile';
    bathFloor.material = 55;
    bathFloor.labour = 70;
    bathFloor.on = true;

    const bathWalls = spec.rooms['r3'].find((l) => l.element === 'Walls')!;
    bathWalls.itemId = 'wl-fulltile';
    bathWalls.material = 50;
    bathWalls.labour = 75;
    bathWalls.on = true;

    const bathFixtures = spec.rooms['r3'].find((l) => l.group === 'Fixtures')!;
    bathFixtures.on = true;

    const fullProj: Project = { ...proj, spec, boq: generateBoq({ ...proj, spec }, MASTER) };
    const schedule = aggregateMaterials(fullProj, MASTER);

    // Kitchen (12 m²) + Hall (10 m²) both default to LVT flooring = 22 m² total
    const lvt = schedule.find((m) => m.name === 'LVT flooring' && m.element === 'Floor');
    expect(lvt).toBeDefined();
    expect(lvt!.totalQty).toBe(22);
    expect(lvt!.roomCount).toBe(2);
    expect(lvt!.materialRate).toBe(33);
    expect(lvt!.materialCost).toBe(22 * 33);
    expect(lvt!.unitRate).toBe(55);
    expect(lvt!.totalCost).toBe(22 * 55);

    // Bathroom floor tile (5 m²) and wall tiles (Full-height wall tiles) must be separate entries
    const floorTile = schedule.find((m) => m.name === 'Floor tile' && m.element === 'Floor');
    const wallTile = schedule.find((m) => m.name === 'Full-height wall tiles' && m.element === 'Walls');
    expect(floorTile).toBeDefined();
    expect(wallTile).toBeDefined();
    expect(floorTile!.key).not.toBe(wallTile!.key);
    expect(floorTile!.totalQty).toBe(5);
    expect(floorTile!.materialCost).toBe(5 * 55);
    expect(floorTile!.totalCost).toBe(5 * 125);
    expect(wallTile!.materialRate).toBe(50);
    expect(wallTile!.unitRate).toBe(125);

    // Verify Finishes come before Fixtures and Services in default category sort
    const firstFinishIdx = schedule.findIndex((m) => m.category === 'Finishes');
    const firstFixtureIdx = schedule.findIndex((m) => m.category === 'Fixtures');
    expect(firstFinishIdx).toBe(0);
    expect(firstFixtureIdx).toBeGreaterThan(firstFinishIdx);

    // Verify editing LVT rate in Material Schedule updates all rooms in BoQ and Specification
    const lvtBoqIds = lvt!.occurrences.map((o) => o.boqId);
    const updatedProj = updateMaterialRate(fullProj, MASTER, lvtBoqIds, 65, 'combined');
    const updatedSchedule = aggregateMaterials(updatedProj, MASTER);
    const updatedLvt = updatedSchedule.find((m) => m.name === 'LVT flooring' && m.element === 'Floor')!;
    expect(updatedLvt.unitRate).toBe(65);
    expect(updatedLvt.totalCost).toBe(22 * 65);
    const kFloorSpec = updatedProj.spec!.rooms['r1'].find((l) => l.element === 'Floor')!;
    expect(Math.round(kFloorSpec.material + kFloorSpec.labour)).toBe(65);

    // Verify editing labour-only rate updates labour while preserving material rate
    const labourUpdatedProj = updateMaterialRate(updatedProj, MASTER, lvtBoqIds, 40, 'labourOnly');
    const labourSchedule = aggregateMaterials(labourUpdatedProj, MASTER);
    const labourLvt = labourSchedule.find((m) => m.name === 'LVT flooring' && m.element === 'Floor')!;
    expect(labourLvt.labourRate).toBe(40);
    expect(labourLvt.labourCost).toBe(22 * 40);

    // Verify "Update project" from Library applies new catalog rates across Specification, BoQ, and Material Schedule
    const updatedCatalog = mergeCatalog(MASTER, { 'fl-lvt': { material: 50, labour: 30 } }, []);
    const refreshedProj = applyLibraryRatesToProject(updatedProj, updatedCatalog);
    const refreshedFloorSpec = refreshedProj.spec!.rooms['r1'].find((l) => l.element === 'Floor')!;
    expect(refreshedFloorSpec.material).toBe(50);
    expect(refreshedFloorSpec.labour).toBe(30);
    const refreshedBoqLvt = refreshedProj.boq!.find((b) => b.id === 'rm:r1:Floor')!;
    expect(refreshedBoqLvt.materialRate + refreshedBoqLvt.labourRate).toBe(80);
  });

  it('groups library catalog items by major category (Finishes, Fixtures) and by room templates', () => {
    expect(catalogMajorCategory('Floor finish')).toBe('Finishes');
    expect(catalogMajorCategory('Wall finish')).toBe('Finishes');
    expect(catalogMajorCategory('Ceiling finish')).toBe('Finishes');
    expect(catalogMajorCategory('Sanitaryware')).toBe('Fixtures');
    expect(catalogMajorCategory('Kitchen')).toBe('Fixtures');
    expect(catalogMajorCategory('Kitchen worktop')).toBe('Worktop');
    expect(catalogMajorCategory('Services')).toBe('Services');
    expect(catalogMajorCategory('Structure & envelope')).toBe('Structure & envelope');

    const roomMap = getRoomItemIds(MASTER);
    expect(ROOM_ORDER).toContain('Kitchen');
    expect(ROOM_ORDER).toContain('Bathroom / En-suite / WC');
    expect(roomMap['Kitchen'].size).toBeGreaterThan(0);
    expect(roomMap['Bathroom / En-suite / WC'].size).toBeGreaterThan(0);
    expect(roomMap['Whole house / Enabling'].size).toBeGreaterThan(0);
  });

  it('allows deleting items from library and adding custom items under specific categories', () => {
    // 1. Verify item deletion in mergeCatalog via deleted ID array
    const targetId = 'fl-vinyl';
    expect(MASTER.items.some((i) => i.id === targetId)).toBe(true);
    const catalogWithDeleted = mergeCatalog(MASTER, {}, [], [targetId]);
    expect(catalogWithDeleted.items.some((i) => i.id === targetId)).toBe(false);

    // 2. Verify adding custom item under a category
    const newFinish = newCustomItem({
      name: 'Polished microcement',
      category: 'Wall finish',
      unit: 'm²',
      material: 40,
      labour: 60,
    });
    const catalogWithNewItem = mergeCatalog(MASTER, {}, [newFinish]);
    const addedItem = catalogWithNewItem.items.find((i) => i.id === newFinish.id);
    expect(addedItem).toBeDefined();
    expect(addedItem!.name).toBe('Polished microcement');
    expect(addedItem!.category).toBe('Wall finish');
    expect(catalogMajorCategory(addedItem!.category)).toBe('Finishes');
    expect(addedItem!.material + addedItem!.labour).toBe(100);

    // 3. Verify custom item can also be deleted
    const catalogWithCustomDeleted = mergeCatalog(MASTER, {}, [newFinish], [newFinish.id]);
    expect(catalogWithCustomDeleted.items.some((i) => i.id === newFinish.id)).toBe(false);
  });

  it('calculates whole house window area in m² from takeoff rooms and allows manual quantity updates', () => {
    const settings = defaultSettings(MASTER);
    const takeoff = sampleHouseTakeoff();
    const totals = houseTotals(takeoff, settings);

    // Sum expected window area across sample rooms
    let expectedWindowArea = 0;
    for (const r of takeoff.rooms) {
      const h = r.windowHeight ?? settings.windowHeight ?? 1.5;
      const w = r.windowWidth || 1.2;
      expectedWindowArea += (r.windows || 0) * w * h;
    }
    expect(totals.windowArea).toBeCloseTo(expectedWindowArea, 1);
    expect(totals.windowArea).toBeGreaterThan(0);

    const proj: Project = { slug: 'test-win', address: 'Test Win', mode: 'detailed', createdAt: '', updatedAt: '', settings, takeoff };
    const spec = syncSpec(proj, MASTER);

    const winLine = spec.wholeHouse.find((l) => l.itemId === 'wh-windows')!;
    expect(winLine).toBeDefined();
    expect(winLine.unit).toBe('m²');
    expect(winLine.qty).toBeCloseTo(totals.windowArea, 1);

    // Verify migration from old projects saved with unit 'No.'
    const oldProj: Project = {
      ...proj,
      spec: {
        ...spec,
        wholeHouse: [
          {
            key: 'wh-windows',
            group: 'Structure & envelope',
            itemId: 'wh-windows',
            label: 'Change all windows (double glazing)',
            unit: 'No.',
            qty: 8,
            material: 420,
            labour: 230,
            on: false,
          },
        ],
      },
    };
    const migrated = syncSpec(oldProj, MASTER);
    const migratedWin = migrated.wholeHouse.find((l) => l.itemId === 'wh-windows')!;
    expect(migratedWin.unit).toBe('m²');
    expect(migratedWin.qty).toBeCloseTo(totals.windowArea, 1);

    // Verify user manual override on quantity is preserved
    const manuallyEditedProj: Project = {
      ...proj,
      spec: {
        ...spec,
        wholeHouse: [
          {
            ...winLine,
            qty: 35.5,
            qtyAuto: undefined,
            qtyEdited: true,
          },
        ],
      },
    };
    const resyncedManual = syncSpec(manuallyEditedProj, MASTER);
    const manualWin = resyncedManual.wholeHouse.find((l) => l.itemId === 'wh-windows')!;
    expect(manualWin.qty).toBe(35.5);
    expect(manualWin.unit).toBe('m²');
  });

  it('sets full electrical rewire and full re-pipe to unit per item and migrates old m² values', () => {
    const rewireMaster = MASTER.items.find((i) => i.id === 'wh-rewire')!;
    const repipeMaster = MASTER.items.find((i) => i.id === 'wh-repipe')!;
    expect(rewireMaster.unit).toBe('item');
    expect(repipeMaster.unit).toBe('item');

    const settings = defaultSettings(MASTER);
    const takeoff = sampleHouseTakeoff();
    const proj: Project = { slug: 'test-services', address: 'Test Services', mode: 'detailed', createdAt: '', updatedAt: '', settings, takeoff };
    const spec = syncSpec(proj, MASTER);

    const rewireLine = spec.wholeHouse.find((l) => l.itemId === 'wh-rewire')!;
    const repipeLine = spec.wholeHouse.find((l) => l.itemId === 'wh-repipe')!;
    expect(rewireLine.unit).toBe('item');
    expect(rewireLine.qty).toBe(1);
    expect(repipeLine.unit).toBe('item');
    expect(repipeLine.qty).toBe(1);

    // Verify migration from older projects saved with unit 'm²' and floorArea qty
    const oldServicesProj: Project = {
      ...proj,
      spec: {
        ...spec,
        wholeHouse: [
          {
            key: 'wh-rewire',
            group: 'Services',
            itemId: 'wh-rewire',
            label: 'Full electrical rewire (incl. consumer unit)',
            unit: 'm²',
            qty: 131.76,
            material: 22,
            labour: 44,
            on: true,
          },
          {
            key: 'wh-repipe',
            group: 'Services',
            itemId: 'wh-repipe',
            label: 'Full re-pipe (heating & water)',
            unit: 'm²',
            qty: 131.76,
            material: 18,
            labour: 27,
            on: false,
          },
        ],
      },
    };
    const migrated = syncSpec(oldServicesProj, MASTER);
    const mRewire = migrated.wholeHouse.find((l) => l.itemId === 'wh-rewire')!;
    const mRepipe = migrated.wholeHouse.find((l) => l.itemId === 'wh-repipe')!;
    expect(mRewire.unit).toBe('item');
    expect(mRewire.qty).toBe(1);
    expect(mRepipe.unit).toBe('item');
    expect(mRepipe.qty).toBe(1);
  });

  it('includes New opening (non structural) under Structural wall opening with £1,000 labour and migrates old Knock down walls label', () => {
    const structuralItem = itemById(MASTER, 'wh-knockdown');
    expect(structuralItem).toBeDefined();
    expect(structuralItem?.name).toBe('Structural wall opening');

    const nonStructuralItem = itemById(MASTER, 'wh-opening-nonstructural');
    expect(nonStructuralItem).toBeDefined();
    expect(nonStructuralItem?.name).toBe('New opening (non structural)');
    expect(nonStructuralItem?.category).toBe('Structure & envelope');
    expect(nonStructuralItem?.unit).toBe('item');
    expect(nonStructuralItem?.material).toBe(0);
    expect(nonStructuralItem?.labour).toBe(1000);

    const kdIdx = MASTER.wholeHouse.findIndex((w) => w.itemId === 'wh-knockdown');
    const nsIdx = MASTER.wholeHouse.findIndex((w) => w.itemId === 'wh-opening-nonstructural');
    expect(kdIdx).toBeGreaterThan(-1);
    expect(nsIdx).toBe(kdIdx + 1);

    const proj: Project = {
      address: '22 Elm Road',
      slug: '22-elm-road',
      mode: 'detailed',
      createdAt: '',
      updatedAt: '',
      takeoff: { ...sampleHouseTakeoff(), rooms: [] },
      settings: defaultSettings(MASTER),
      spec: {
        wholeHouse: [
          {
            key: 'wh-knockdown',
            group: 'Structure & envelope',
            itemId: 'wh-knockdown',
            label: 'Knock down walls',
            unit: 'item',
            qty: 1,
            material: 600,
            labour: 1400,
            on: false,
          },
        ],
        rooms: {},
      },
    };
    const synced = syncSpec(proj, MASTER);
    const mStructural = synced.wholeHouse.find((l) => l.itemId === 'wh-knockdown')!;
    expect(mStructural.label).toBe('Structural wall opening');
    const mNonStructural = synced.wholeHouse.find((l) => l.itemId === 'wh-opening-nonstructural')!;
    expect(mNonStructural).toBeDefined();
    expect(mNonStructural.label).toBe('New opening (non structural)');
    expect(mNonStructural.unit).toBe('item');
    expect(mNonStructural.material).toBe(0);
    expect(mNonStructural.labour).toBe(1000);
  });

  it('removes duplicate whole-house installation fees and updates San Fit installation fee to Bathroom installation fee £3,500', () => {
    // 1. Verify wh- duplicates are removed from catalog
    expect(itemById(MASTER, 'wh-santfit')).toBeUndefined();
    expect(itemById(MASTER, 'wh-mep')).toBeUndefined();
    expect(itemById(MASTER, 'wh-ktinstall')).toBeUndefined();
    expect(MASTER.wholeHouse.find((w) => w.itemId === 'wh-santfit')).toBeUndefined();
    expect(MASTER.wholeHouse.find((w) => w.itemId === 'wh-mep')).toBeUndefined();
    expect(MASTER.wholeHouse.find((w) => w.itemId === 'wh-ktinstall')).toBeUndefined();

    // 2. Verify Others category in catalog has no duplicates
    const others = MASTER.items.filter((it) => it.category === 'Others');
    const names = others.map((it) => it.name);
    const uniqueNames = new Set(names);
    expect(names.length).toBe(uniqueNames.size);
    expect(names).toEqual([
      'Bathroom installation fee',
      'Bathroom (w/ shower) installation fee',
      'MEP installation fee',
      'Kitchen cabinet installation fee',
      'Kitchen MEP installation fee',
    ]);

    const bathInstall = itemById(MASTER, 'fx-santfit')!;
    expect(bathInstall.name).toBe('Bathroom installation fee');
    expect(bathInstall.material).toBe(0);
    expect(bathInstall.labour).toBe(3500);

    const bathShowerInstall = itemById(MASTER, 'fx-santfit-shower')!;
    expect(bathShowerInstall.name).toBe('Bathroom (w/ shower) installation fee');
    expect(bathShowerInstall.material).toBe(0);
    expect(bathShowerInstall.labour).toBe(4000);
    expect(bathShowerInstall.unit).toBe('item');
    expect(bathShowerInstall.category).toBe('Others');

    // 3. Verify auto-migration from old San Fit installation fee (£2000)
    const oldProj: Project = {
      slug: 'test-migrate-bath',
      address: 'Bath Migrate Test',
      mode: 'detailed',
      createdAt: '',
      updatedAt: '',
      settings: defaultSettings(MASTER),
      takeoff: {
        rooms: [
          {
            id: 'b-old',
            level: 'GF',
            name: 'Bathroom',
            type: 'wet',
            isUnnamed: false,
            missingDimOnPlan: false,
            length: 2,
            width: 2,
            height: 2.4,
            doors: 1,
            windows: 0,
            windowWidth: 1.2,
          },
        ],
      },
      spec: {
        wholeHouse: [],
        rooms: {
          'b-old': [
            {
              key: 'fx-santfit',
              group: 'Others',
              itemId: 'fx-santfit',
              label: 'San Fit installation fee',
              unit: 'item',
              qty: 1,
              material: 0,
              labour: 2000,
              on: true,
            },
          ],
        },
      },
    };

    const synced = syncSpec(oldProj, MASTER);
    const migratedBathFee = synced.rooms['b-old'].find((l) => l.itemId === 'fx-santfit')!;
    expect(migratedBathFee.label).toBe('Bathroom installation fee');
    expect(migratedBathFee.material).toBe(0);
    expect(migratedBathFee.labour).toBe(3500);
    expect(migratedBathFee.on).toBe(true);
  });

  it('calculates external wall area based on building height (exclude roof) and 45 degree pitch roof gable', () => {
    const settingsWithBldg = {
      ...defaultSettings(MASTER),
      buildingHeightExcludeRoof: 5.0,
      buildingPerimeter: 20.0,
    };
    const totals = houseTotals(sampleHouseTakeoff(), settingsWithBldg);
    // (5.0 * 20.0) + (5.5^2 / 2 = 15.125) = 100 + 15.1 = 115.1 m²
    expect(totals.externalWallArea).toBe(115.13);

    const proj: Project = {
      slug: 'test-ext-wall',
      address: 'Ext Wall Test',
      mode: 'detailed',
      createdAt: '',
      updatedAt: '',
      settings: settingsWithBldg,
      takeoff: sampleHouseTakeoff(),
    };
    const synced = syncSpec(proj, MASTER);
    const renderLine = synced.wholeHouse.find((l) => l.itemId === 'wh-render')!;
    expect(renderLine).toBeDefined();
    expect(renderLine.qty).toBe(115.13);
    expect(renderLine.unit).toBe('m²');
  });

  it('updates heating items: deletes New heating system, renames boiler replacement to £3000, and adds Smart thermostat £150', () => {
    // 1. New heating system deleted
    expect(itemById(MASTER, 'wh-heating')).toBeUndefined();
    expect(MASTER.wholeHouse.find((w) => w.itemId === 'wh-heating')).toBeUndefined();

    // 2. Boiler replacement renamed and £3,000
    const boiler = itemById(MASTER, 'wh-boiler')!;
    expect(boiler).toBeDefined();
    expect(boiler.name).toBe('Boiler replacement');
    expect(boiler.material + boiler.labour).toBe(3000);

    // 3. Smart thermostat added £150
    const thermostat = itemById(MASTER, 'wh-thermostat')!;
    expect(thermostat).toBeDefined();
    expect(thermostat.name).toBe('Smart thermostat');
    expect(thermostat.category).toBe('Services');
    expect(thermostat.unit).toBe('item');
    expect(thermostat.material + thermostat.labour).toBe(150);
    expect(MASTER.wholeHouse.find((w) => w.itemId === 'wh-thermostat')).toBeDefined();

    // 4. Migration from Boiler replacement only
    const oldBoilerProj: Project = {
      slug: 'test-boiler',
      address: 'Boiler Test',
      mode: 'detailed',
      createdAt: '',
      updatedAt: '',
      settings: defaultSettings(MASTER),
      takeoff: { ...sampleHouseTakeoff(), rooms: [] },
      spec: {
        wholeHouse: [
          {
            key: 'wh-boiler',
            group: 'Services',
            itemId: 'wh-boiler',
            label: 'Boiler replacement only',
            unit: 'item',
            qty: 1,
            material: 1700,
            labour: 1000,
            on: false,
          },
        ],
        rooms: {},
      },
    };
    const synced = syncSpec(oldBoilerProj, MASTER);
    const mBoiler = synced.wholeHouse.find((l) => l.itemId === 'wh-boiler')!;
    expect(mBoiler.label).toBe('Boiler replacement');
    expect(mBoiler.material + mBoiler.labour).toBe(3000);
  });

  it('omits damp proofing course from catalog and spec', () => {
    expect(itemById(MASTER, 'wh-damp')).toBeUndefined();
    expect(MASTER.wholeHouse.find((w) => w.itemId === 'wh-damp')).toBeUndefined();

    const oldDampProj: Project = {
      slug: 'test-damp',
      address: 'Damp Test',
      mode: 'detailed',
      createdAt: '',
      updatedAt: '',
      settings: defaultSettings(MASTER),
      takeoff: { ...sampleHouseTakeoff(), rooms: [] },
      spec: {
        wholeHouse: [
          {
            key: 'wh-damp',
            group: 'Structure & envelope',
            itemId: 'wh-damp',
            label: 'Damp proofing course',
            unit: 'item',
            qty: 1,
            material: 900,
            labour: 1850,
            on: false,
          },
        ],
        rooms: {},
      },
    };
    const synced = syncSpec(oldDampProj, MASTER);
    expect(synced.wholeHouse.find((l) => l.key === 'wh-damp' || l.label === 'Damp proofing course')).toBeUndefined();
  });

  it('omits bathroom/kitchen paint (cl-moist) from catalog, wet template, and merged user state', () => {
    expect(itemById(MASTER, 'cl-moist')).toBeUndefined();
    expect(MASTER.roomTemplates.wet.Ceiling).not.toContain('cl-moist');
    expect(MASTER.roomTemplates.wet.Ceiling).toEqual(['cl-skim', 'cl-paint', 'cl-board']);

    const customPaint = newCustomItem({
      name: 'bathroom/ kitchen paint(2 coats)',
      category: 'Ceiling finish',
      unit: 'm²',
      material: 3,
      labour: 12,
    });
    const merged = mergeCatalog(MASTER, {}, [customPaint]);
    expect(merged.items.find((i) => i.name.toLowerCase().includes('bathroom/ kitchen paint'))).toBeUndefined();
    expect(merged.items.find((i) => i.id === 'cl-moist')).toBeUndefined();
  });

  it('provides Galley with the exact same wall finishes choice as Reception', () => {
    expect(MASTER.roomTemplates.kitchen.Walls).toEqual(MASTER.roomTemplates.living.Walls);
    expect(MASTER.roomTemplates.kitchen.Walls).toEqual([
      'wl-repair',
      'wl-plaster',
      'wl-paint',
      'wl-tilepaint',
      'wl-paper',
    ]);

    const settings = defaultSettings(MASTER);
    const galley = {
      id: 'g-1',
      level: 'GF',
      name: 'Galley',
      type: 'kitchen' as const,
      isUnnamed: false,
      missingDimOnPlan: false,
      length: 2.51,
      width: 2.1,
      height: 2.57,
      doors: 1,
      windows: 1,
      windowWidth: 1.2,
    };
    const reception = {
      id: 'r-1',
      level: 'GF',
      name: 'Reception (rear)',
      type: 'living' as const,
      isUnnamed: false,
      missingDimOnPlan: false,
      length: 4.0,
      width: 3.5,
      height: 2.57,
      doors: 1,
      windows: 1,
      windowWidth: 1.5,
    };

    const proj: Project = {
      slug: 'test-galley-reception',
      address: 'Test Galley Reception',
      mode: 'detailed',
      createdAt: '',
      updatedAt: '',
      settings,
      takeoff: { rooms: [galley, reception] },
    };

    const spec = syncSpec(proj, MASTER);
    const galleyWallLine = spec.rooms['g-1'].find((l) => l.key === 'Walls')!;
    const receptionWallLine = spec.rooms['r-1'].find((l) => l.key === 'Walls')!;

    expect(galleyWallLine.options).toEqual(receptionWallLine.options);
    expect(galleyWallLine.options).toEqual([
      'wl-repair',
      'wl-plaster',
      'wl-paint',
      'wl-tilepaint',
      'wl-paper',
    ]);
  });

  it('adds Splash panel (£90/m²) under Worktop in kitchen specification and BoQ', () => {
    // 1. Catalog item verification
    const splashItem = itemById(MASTER, 'kt-splash');
    expect(splashItem).toBeDefined();
    expect(splashItem!.name).toBe('Splash panel');
    expect(splashItem!.category).toBe('Kitchen worktop');
    expect(splashItem!.unit).toBe('m²');
    expect(splashItem!.material + splashItem!.labour).toBe(90);

    // 2. Kitchen template verification
    expect(MASTER.roomTemplates.kitchen.SplashPanel).toContain('kt-splash');

    // 3. Spec generation for kitchen
    const settings = defaultSettings(MASTER);
    const kitchen = {
      id: 'k-1',
      level: 'GF',
      name: 'Kitchen',
      type: 'kitchen' as const,
      isUnnamed: false,
      missingDimOnPlan: false,
      length: 4.0,
      width: 3.5,
      height: 2.5,
      doors: 1,
      windows: 1,
      windowWidth: 1.2,
    };
    const proj: Project = {
      slug: 'test-splash-panel',
      address: 'Test Splash Panel',
      mode: 'detailed',
      createdAt: '',
      updatedAt: '',
      settings,
      takeoff: { rooms: [kitchen] },
    };

    const spec = syncSpec(proj, MASTER);
    const kLines = spec.rooms['k-1'];
    const worktopLine = kLines.find((l) => l.key === 'Worktop')!;
    const splashLine = kLines.find((l) => l.key === 'SplashPanel')!;

    expect(worktopLine).toBeDefined();
    expect(worktopLine.group).toBe('Worktop');

    expect(splashLine).toBeDefined();
    expect(splashLine.group).toBe('Worktop');
    expect(splashLine.label).toBe('Splash panel');
    expect(splashLine.unit).toBe('m²');
    expect(splashLine.material + splashLine.labour).toBe(90);

    // 4. BoQ generation when ticked on
    const projWithOn = {
      ...proj,
      spec: {
        ...spec,
        rooms: {
          'k-1': kLines.map((l) => (l.key === 'SplashPanel' ? { ...l, on: true, qty: 3 } : l)),
        },
      },
    };
    const boq = generateBoq(projWithOn, MASTER);
    const boqSplash = boq.find((b) => b.id === 'rm:k-1:SplashPanel')!;
    expect(boqSplash).toBeDefined();
    expect(boqSplash.category).toBe('Worktop');
    expect(boqSplash.description).toBe('Splash panel');
    expect(boqSplash.unit).toBe('m²');
    expect(boqSplash.qty).toBe(3);
    expect(boqSplash.materialRate + boqSplash.labourRate).toBe(90);
  });

  it('adds New gutter (uPVC) and New rainwater pipes (uPVC) at £50/m² extracting External wall perimeter', () => {
    // 1. Catalog items
    const gutter = itemById(MASTER, 'wh-gutter');
    expect(gutter).toBeDefined();
    expect(gutter!.name).toBe('New gutter (uPVC)');
    expect(gutter!.category).toBe('Structure & envelope');
    expect(gutter!.unit).toBe('m²');
    expect(gutter!.material + gutter!.labour).toBe(50);

    const rainwater = itemById(MASTER, 'wh-rainwater');
    expect(rainwater).toBeDefined();
    expect(rainwater!.name).toBe('New rainwater pipes (uPVC)');
    expect(rainwater!.category).toBe('Structure & envelope');
    expect(rainwater!.unit).toBe('m²');
    expect(rainwater!.material + rainwater!.labour).toBe(50);

    // 2. Whole house default basis
    const whGutter = MASTER.wholeHouse.find((w) => w.itemId === 'wh-gutter')!;
    expect(whGutter).toBeDefined();
    expect(whGutter.qtyBasis).toBe('externalWallPerimeter');

    const whRainwater = MASTER.wholeHouse.find((w) => w.itemId === 'wh-rainwater')!;
    expect(whRainwater).toBeDefined();
    expect(whRainwater.qtyBasis).toBe('externalWallPerimeter');

    // 3. Extraction from External wall perimeter (exclude party wall)
    const settings = {
      ...defaultSettings(MASTER),
      buildingPerimeter: 11.0, // Mid-terrace preset
      buildingHeightExcludeRoof: 5.5,
    };
    const proj: Project = {
      slug: 'test-gutters',
      address: 'Test Gutters',
      mode: 'detailed',
      createdAt: '',
      updatedAt: '',
      settings,
      takeoff: sampleHouseTakeoff(),
    };

    const synced = syncSpec(proj, MASTER);
    const gLine = synced.wholeHouse.find((l) => l.itemId === 'wh-gutter')!;
    const rLine = synced.wholeHouse.find((l) => l.itemId === 'wh-rainwater')!;

    expect(gLine).toBeDefined();
    expect(gLine.qty).toBe(11.0);
    expect(gLine.unit).toBe('m²');
    expect(gLine.material + gLine.labour).toBe(50);

    expect(rLine).toBeDefined();
    expect(rLine.qty).toBe(11.0);
    expect(rLine.unit).toBe('m²');
    expect(rLine.material + rLine.labour).toBe(50);

    // 4. Update perimeter to End-terrace (20m)
    const projEndTerrace = {
      ...proj,
      settings: { ...settings, buildingPerimeter: 20.0 },
    };
    const syncedEnd = syncSpec(projEndTerrace, MASTER);
    expect(syncedEnd.wholeHouse.find((l) => l.itemId === 'wh-gutter')!.qty).toBe(20.0);
    expect(syncedEnd.wholeHouse.find((l) => l.itemId === 'wh-rainwater')!.qty).toBe(20.0);
  });

  it('adds New stud partition wall (£100/m²) to whole house items and exports PDF', async () => {
    // 1. Catalog item definition
    const studwall = itemById(MASTER, 'wh-studwall');
    expect(studwall).toBeDefined();
    expect(studwall!.name).toBe('New stud partition wall');
    expect(studwall!.category).toBe('Structure & envelope');
    expect(studwall!.unit).toBe('m²');
    expect(studwall!.material + studwall!.labour).toBe(100);

    // 2. Whole house entry
    const whStudwall = MASTER.wholeHouse.find((w) => w.itemId === 'wh-studwall')!;
    expect(whStudwall).toBeDefined();
    expect(whStudwall.defaultQty).toBe(0);

    // 3. syncSpec includes New stud partition wall
    const proj: Project = {
      slug: 'test-studwall',
      address: '10 Wall Close',
      mode: 'detailed',
      createdAt: '',
      updatedAt: '',
      settings: defaultSettings(MASTER),
      takeoff: sampleHouseTakeoff(),
    };
    const synced = syncSpec(proj, MASTER);
    const studLine = synced.wholeHouse.find((l) => l.itemId === 'wh-studwall')!;
    expect(studLine).toBeDefined();
    expect(studLine.label).toBe('New stud partition wall');
    expect(studLine.unit).toBe('m²');
    expect(studLine.material + studLine.labour).toBe(100);

    // 4. Turning on in specification generates BoQ line and material schedule
    const modifiedWh = synced.wholeHouse.map((l) =>
      l.itemId === 'wh-studwall' ? { ...l, on: true, qty: 15 } : l,
    );
    const projWithStud: Project = {
      ...proj,
      spec: { ...synced, wholeHouse: modifiedWh },
    };
    const boq = generateBoq(projWithStud, MASTER);
    const boqStud = boq.find((b) => b.id === 'wh:wh-studwall')!;
    expect(boqStud).toBeDefined();
    expect(boqStud.description).toBe('New stud partition wall');
    expect(boqStud.qty).toBe(15);
    expect(boqStud.unit).toBe('m²');
    expect(boqStud.materialRate + boqStud.labourRate).toBe(100);
    expect(boqStud.qty * (boqStud.materialRate + boqStud.labourRate)).toBe(1500);

    const mats = aggregateMaterials(projWithStud, MASTER);
    const matStud = mats.find((m) => m.name === 'New stud partition wall')!;
    expect(matStud).toBeDefined();
    expect(matStud.totalQty).toBe(15);
    expect(matStud.unitRate).toBe(100);
    expect(matStud.totalCost).toBe(1500);

    // 5. Exporters exist
    const exporters = await import('./exporters');
    expect(typeof exporters.exportBoqPdf).toBe('function');
    expect(typeof exporters.exportMaterialsPdf).toBe('function');
  });

  it('supports planFiles on project for viewing uploaded and survey floor plans', () => {
    const proj: Project = {
      slug: 'test-plans',
      address: '25 Architecture Ave',
      mode: 'detailed',
      createdAt: '',
      updatedAt: '',
      settings: defaultSettings(MASTER),
      takeoff: sampleHouseTakeoff(),
      planFiles: [
        { level: 'GF', name: 'ground_floor_custom.pdf', url: 'data:application/pdf;base64,dummy' },
        { level: '1F', name: 'first_floor_custom.png', url: 'data:image/png;base64,dummy' },
      ],
    };

    expect(proj.planFiles).toHaveLength(2);
    expect(proj.planFiles![0].level).toBe('GF');
    expect(proj.planFiles![0].name).toBe('ground_floor_custom.pdf');
    expect(proj.planFiles![1].level).toBe('1F');
    expect(proj.planFiles![1].name).toBe('first_floor_custom.png');

    const synced = syncSpec(proj, MASTER);
    expect(synced.rooms).toBeDefined();
  });

  it('adds New internal door (unit: No., £185) as an item for each room', () => {
    // 1. Catalog item definition under Doors
    const doorItem = itemById(MASTER, 'dr-internal');
    expect(doorItem).toBeDefined();
    expect(doorItem!.name).toBe('New internal door');
    expect(doorItem!.category).toBe('Doors');
    expect(doorItem!.unit).toBe('No.');
    expect(doorItem!.material).toBe(95);
    expect(doorItem!.labour).toBe(90);
    expect(doorItem!.material + doorItem!.labour).toBe(185);

    // 2. Room templates include dr-internal in Doors
    expect(MASTER.roomTemplates.living.Doors).toContain('dr-internal');
    expect(MASTER.roomTemplates.bedroom.Doors).toContain('dr-internal');
    expect(MASTER.roomTemplates.wet.Doors).toContain('dr-internal');
    expect(MASTER.roomTemplates.kitchen.Doors).toContain('dr-internal');
    expect(MASTER.roomTemplates.circulation.Doors).toContain('dr-internal');

    // 3. Whole house does not have wh-intdoor
    expect(MASTER.wholeHouse.find((w) => w.itemId === 'wh-intdoor' || w.itemId === 'dr-internal')).toBeUndefined();

    // 4. syncSpec generates New internal door for every room in project
    const proj: Project = {
      slug: 'test-doors',
      address: '15 Maple Grove',
      mode: 'detailed',
      createdAt: '',
      updatedAt: '',
      settings: defaultSettings(MASTER),
      takeoff: sampleHouseTakeoff(),
    };
    const synced = syncSpec(proj, MASTER);

    // Whole house does NOT have New internal door
    expect(synced.wholeHouse.find((l) => l.key === 'dr-internal' || l.label === 'New internal door')).toBeUndefined();

    // Each room has New internal door linked to its door count, unticked until user input
    let totalRoomDoors = 0;
    for (const r of proj.takeoff.rooms) {
      const roomLines = synced.rooms[r.id];
      expect(roomLines).toBeDefined();
      const doorLine = roomLines.find((l) => l.key === 'dr-internal' || l.group === 'Doors');
      expect(doorLine).toBeDefined();
      expect(doorLine!.label).toBe('New internal door');
      expect(doorLine!.group).toBe('Doors');
      expect(doorLine!.unit).toBe('No.');
      expect(doorLine!.material + doorLine!.labour).toBe(185);
      const expectedDoors = r.doors !== undefined && r.doors !== null ? r.doors : 1;
      expect(doorLine!.qty).toBe(expectedDoors);
      expect(doorLine!.on).toBe(false);
      // Simulate user ticking the door box for rooms with doors
      if (expectedDoors > 0) {
        doorLine!.on = true;
        totalRoomDoors += doorLine!.qty;
      }
    }
    expect(totalRoomDoors).toBe(16);

    const tickedProj: Project = { ...proj, spec: synced };

    // 5. BoQ generation includes Doors lines for rooms with doors
    const boq = generateBoq(tickedProj, MASTER);
    const doorBoq = boq.filter((b) => b.category === 'Doors' && b.description === 'New internal door');
    // 15 rooms have doors (Landing and Passage have 0 doors; Hall & stairs has 2 doors)
    expect(doorBoq.length).toBe(15);
    const sumBoqDoors = doorBoq.reduce((s, b) => s + b.qty, 0);
    expect(sumBoqDoors).toBe(16);

    // 6. Material Schedule aggregates New internal door across rooms
    const mats = aggregateMaterials(tickedProj, MASTER);
    const doorMat = mats.find((m) => m.name === 'New internal door');
    expect(doorMat).toBeDefined();
    expect(doorMat!.category).toBe('Doors');
    expect(doorMat!.totalQty).toBe(16);
    expect(doorMat!.unit).toBe('No.');
    expect(doorMat!.materialRate).toBe(95);
    expect(doorMat!.labourRate).toBe(90);
    expect(doorMat!.totalCost).toBe(16 * 185); // £2,960
    expect(doorMat!.occurrences.length).toBe(15);

    // 7. Migration from old wholeHouse door lines
    const oldProj: Project = {
      ...proj,
      spec: {
        ...synced,
        wholeHouse: [
          {
            key: 'wh-intdoors',
            group: 'Internal & enabling',
            itemId: 'wh-intdoors',
            label: 'Change all internal doors',
            unit: 'No.',
            qty: 16,
            material: 180,
            labour: 170,
            on: true,
          },
          {
            key: 'wh-intdoor',
            group: 'Internal & enabling',
            itemId: 'wh-intdoor',
            label: 'New internal door',
            unit: 'No.',
            qty: 16,
            material: 95,
            labour: 90,
            on: true,
          },
        ],
      },
    };
    const migrated = syncSpec(oldProj, MASTER);
    expect(migrated.wholeHouse.filter((l) => l.label === 'Change all internal doors' || l.label === 'New internal door')).toHaveLength(0);
  });

  it('omits san fit installation fee, MEP installation fee, kitchen cabinet installation fee, replaster walls & ceiling (re-skim), waterproofing, and new ceiling (whole house) from general whole house', () => {
    // 1. Verify MASTER.wholeHouse does not have any of these items
    const omittedKeys = ['wh-santfit', 'wh-mep', 'wh-ktinstall', 'wh-reskim', 'wh-waterproof', 'wh-ceilings', 'wh-ceiling', 'fx-santfit', 'fx-mep', 'kt-install'];
    for (const key of omittedKeys) {
      expect(MASTER.wholeHouse.find((w) => w.itemId === key)).toBeUndefined();
    }

    // 2. Fresh project syncSpec produces none of them in wholeHouse
    const proj: Project = {
      slug: 'test-omit-wh',
      address: '10 Downing St',
      mode: 'detailed',
      createdAt: '',
      updatedAt: '',
      settings: defaultSettings(MASTER),
      takeoff: sampleHouseTakeoff(),
    };
    const synced = syncSpec(proj, MASTER);
    const whLabels = synced.wholeHouse.map((l) => l.label.toLowerCase());
    expect(whLabels.some((lbl) => lbl.includes('san fit') || lbl.includes('bathroom installation'))).toBe(false);
    expect(whLabels.some((lbl) => lbl.includes('mep installation'))).toBe(false);
    expect(whLabels.some((lbl) => lbl.includes('kitchen cabinet installation') || lbl.includes('kitchen installation fee'))).toBe(false);
    expect(whLabels.some((lbl) => lbl.includes('replaster') || lbl.includes('reskim'))).toBe(false);
    expect(whLabels.some((lbl) => lbl.includes('waterproofing'))).toBe(false);
    expect(whLabels.some((lbl) => lbl.includes('new ceiling'))).toBe(false);

    // 3. Project with older wholeHouse entries (matching user screenshot) is cleanly migrated/omitted
    const oldProj: Project = {
      ...proj,
      spec: {
        ...synced,
        wholeHouse: [
          {
            key: 'wh-reskim',
            group: 'Internal & enabling',
            itemId: 'wh-reskim',
            label: 'Replaster walls & ceilings (re-skim)',
            unit: 'm²',
            qty: 131.76,
            material: 22,
            labour: 64,
            on: false,
          },
          {
            key: 'wh-waterproof',
            group: 'Internal & enabling',
            itemId: 'wh-waterproof',
            label: 'Waterproofing',
            unit: 'item',
            qty: 1,
            material: 150,
            labour: 250,
            on: false,
          },
          {
            key: 'wh-ceilings',
            group: 'Internal & enabling',
            itemId: 'wh-ceilings',
            label: 'New ceilings (whole house)',
            unit: 'm²',
            qty: 131.76,
            material: 10,
            labour: 18,
            on: false,
          },
          {
            key: 'wh-santfit',
            group: 'Others',
            label: 'San Fit installation fee',
            unit: 'item',
            qty: 1,
            material: 0,
            labour: 2000,
            on: false,
          },
          {
            key: 'wh-mep',
            group: 'Others',
            label: 'MEP installation fee',
            unit: 'item',
            qty: 1,
            material: 0,
            labour: 1500,
            on: false,
          },
          {
            key: 'wh-ktinstall',
            group: 'Others',
            label: 'Kitchen cabinet installation fee',
            unit: 'item',
            qty: 1,
            material: 0,
            labour: 2500,
            on: false,
          },
        ],
      },
    };
    const migrated = syncSpec(oldProj, MASTER);
    const mLabels = migrated.wholeHouse.map((l) => l.label.toLowerCase());
    expect(mLabels.some((lbl) => lbl.includes('san fit') || lbl.includes('bathroom installation'))).toBe(false);
    expect(mLabels.some((lbl) => lbl.includes('mep installation'))).toBe(false);
    expect(mLabels.some((lbl) => lbl.includes('kitchen cabinet installation') || lbl.includes('kitchen installation fee'))).toBe(false);
    expect(mLabels.some((lbl) => lbl.includes('replaster') || lbl.includes('reskim'))).toBe(false);
    expect(mLabels.some((lbl) => lbl.includes('waterproofing'))).toBe(false);
    expect(mLabels.some((lbl) => lbl.includes('new ceiling'))).toBe(false);

    // 4. Verify that Bathrooms and Kitchens still have their respective room-level fees
    const bathRoom = proj.takeoff.rooms.find((r) => r.name.toLowerCase().includes('bathroom'))!;
    const bathLines = migrated.rooms[bathRoom.id];
    expect(bathLines.some((l) => l.label.includes('Bathroom installation fee'))).toBe(true);
    expect(bathLines.some((l) => l.label.includes('MEP installation fee'))).toBe(true);
    expect(bathLines.some((l) => l.label.includes('Waterproofing'))).toBe(true);

    const kitRoom = proj.takeoff.rooms.find((r) => r.name.toLowerCase().includes('kitchen'))!;
    const kitLines = migrated.rooms[kitRoom.id];
    expect(kitLines.some((l) => l.label.includes('Kitchen cabinet installation fee'))).toBe(true);
    expect(kitLines.some((l) => l.label.includes('Kitchen MEP installation fee'))).toBe(true);

    // 5. BoQ does not include omitted items under General / Whole house
    const boq = generateBoq(oldProj, MASTER);
    const whBoq = boq.filter((b) => b.section === 'General / Whole house');
    const whBoqDescs = whBoq.map((b) => b.description.toLowerCase());
    expect(whBoqDescs.some((d) => d.includes('san fit'))).toBe(false);
    expect(whBoqDescs.some((d) => d.includes('mep installation'))).toBe(false);
    expect(whBoqDescs.some((d) => d.includes('kitchen cabinet installation'))).toBe(false);
    expect(whBoqDescs.some((d) => d.includes('replaster') || d.includes('reskim'))).toBe(false);
    expect(whBoqDescs.some((d) => d.includes('waterproofing'))).toBe(false);
    expect(whBoqDescs.some((d) => d.includes('new ceiling'))).toBe(false);
  });

  it('creates basement rooms with level B and generates corresponding specification and BoQ', () => {
    const bRoom = newBlankRoom('B', 1, 2.4);
    expect(bRoom.level).toBe('B');
    expect(bRoom.name).toBe('Basement');
    expect(bRoom.isUnnamed).toBe(false);
    expect(bRoom.windows).toBe(0);

    const bRoom2 = newBlankRoom('B', 2, 2.4);
    expect(bRoom2.level).toBe('B');
    expect(bRoom2.name).toBe('Basement (2)');

    expect(levelLabel('B')).toBe('Basement');

    const proj: Project = {
      slug: 'test-basement',
      address: '12 Basement Rd',
      mode: 'detailed',
      createdAt: '',
      updatedAt: '',
      settings: defaultSettings(MASTER),
      takeoff: {
        rooms: [
          {
            ...bRoom,
            length: 4.5,
            width: 3.5,
            height: 2.4,
            doors: 1,
            windows: 0,
          },
        ],
      },
    };
    const synced = syncSpec(proj, MASTER);
    expect(synced.rooms[bRoom.id]).toBeDefined();
    expect(synced.rooms[bRoom.id].every((l) => !l.on)).toBe(true);

    // Simulate user ticking basement finishes
    const tickedProj: Project = {
      ...proj,
      spec: {
        ...synced,
        rooms: {
          [bRoom.id]: synced.rooms[bRoom.id].map((l) => (l.key === 'Floor' ? { ...l, on: true } : l)),
        },
      },
    };
    const boq = generateBoq(tickedProj, MASTER);
    const bBoq = boq.filter((b) => b.section === 'Basement');
    expect(bBoq.length).toBeGreaterThan(0);
    expect(bBoq.every((b) => b.room === 'Basement')).toBe(true);
  });

  it('presets all specification checkboxes as unticked (on: false) across whole-house and room items until user input', () => {
    const settings = defaultSettings(MASTER);
    const takeoff = sampleHouseTakeoff();
    const proj: Project = { slug: 'test-unticked', address: '', mode: 'detailed', createdAt: '', updatedAt: '', settings, takeoff };
    const spec = syncSpec(proj, MASTER);

    // Every whole-house item must start unticked
    expect(spec.wholeHouse.length).toBeGreaterThan(0);
    expect(spec.wholeHouse.every((l) => l.on === false)).toBe(true);

    // Every room item (Finishes, Doors, Worktop, Kitchen units, Lighting, Heating, Fixtures, Others) must start unticked
    for (const r of takeoff.rooms) {
      const roomLines = spec.rooms[r.id];
      expect(roomLines.length).toBeGreaterThan(0);
      expect(roomLines.every((l) => l.on === false)).toBe(true);
    }

    // BoQ must be empty until the user ticks at least one item
    expect(generateBoq({ ...proj, spec }, MASTER)).toHaveLength(0);
  });

  it('parses new floor plans (numbered bedrooms, living room, kitchen/diner, imperial/metric dimensions) without falling back to previous sampleHouseTakeoff data', () => {
    const parsedGF = parseTokensToRooms(
      [
        { text: 'Living Room 4.80m x 3.60m', x: 120, y: 120 },
        { text: 'Kitchen / Diner', x: 350, y: 120 },
        { text: "5.20m (17'1\") x 3.40m (11'2\")", x: 350, y: 140 },
        { text: 'Hallway', x: 220, y: 260 },
        { text: '4.10m x 1.80m', x: 220, y: 280 },
      ],
      'GF',
    );
    expect(parsedGF.map((r) => r.name)).toEqual(['Living room', 'Kitchen / diner', 'Hallway']);
    expect(parsedGF[0].length).toBe(4.8);
    expect(parsedGF[0].width).toBe(3.6);
    expect(parsedGF[1].length).toBe(5.2);
    expect(parsedGF[1].width).toBe(3.4);
    expect(parsedGF[2].length).toBe(4.1);
    expect(parsedGF[2].width).toBe(1.8);
    // Must not inject sampleHouseTakeoff rooms like Galley or Reception (rear)
    expect(parsedGF.some((r) => r.name === 'Galley' || r.name === 'Reception (rear)')).toBe(false);

    const parsed1F = parseTokensToRooms(
      [
        { text: 'Bedroom 1', x: 100, y: 100 },
        { text: '4.20m x 3.50m', x: 100, y: 120 },
        { text: 'Bedroom 2', x: 320, y: 100 },
        { text: "11'6\" x 9'10\"", x: 320, y: 120 },
        { text: 'Bathroom', x: 320, y: 260 },
        { text: '2.40m x 1.90m', x: 320, y: 280 },
      ],
      '1F',
    );
    expect(parsed1F.map((r) => r.name)).toEqual(['Bedroom 1', 'Bedroom 2', 'Bathroom']);
    expect(parsed1F[0].length).toBe(4.2);
    expect(parsed1F[0].width).toBe(3.5);
    expect(parsed1F[1].length).toBeCloseTo(3.51, 1);
    expect(parsed1F[1].width).toBeCloseTo(3.0, 1);
    expect(parsed1F[2].length).toBe(2.4);
    expect(parsed1F[2].width).toBe(1.9);
  });

  it('supports Vercel Blob sharing: share IDs, URL building, PIN hashing, library merge, and floor plan asset offloading', async () => {
    const generated = generateShareId('12 Sample Lane, London');
    expect(isValidShareId(generated)).toBe(true);
    expect(extractShareIdFromSearch(`?share=${generated}`)).toBe(generated);
    expect(extractShareIdFromSearch('?share=bad!id')).toBeNull();
    expect(extractShareIdFromSearch('')).toBeNull();
    expect(buildShareUrl(generated, 'https://example.vercel.app')).toBe(
      `https://example.vercel.app/?share=${encodeURIComponent(generated)}`,
    );

    expect(await hashPin('')).toBeUndefined();
    expect(await hashPin('   ')).toBeUndefined();
    const pinHash1 = await hashPin('4820');
    const pinHash2 = await hashPin(' 4820 ');
    expect(pinHash1).toBeDefined();
    expect(pinHash1).toBe(pinHash2);
    expect(pinHash1).not.toBe(await hashPin('9999'));

    const settings = defaultSettings(MASTER);
    const projWithPlans: Project = {
      slug: 'sample-lane',
      address: 'Sample Lane',
      mode: 'detailed',
      createdAt: '2026-11-14T10:00:00.000Z',
      updatedAt: '2026-11-14T10:00:00.000Z',
      settings,
      takeoff: { rooms: [newBlankRoom('GF', 1)] },
      planFiles: [
        { level: 'GF', name: 'ground-floor.png', url: 'data:image/png;base64,iVBORw0KGgo=' },
        { level: '1F', name: 'first-floor.pdf', url: 'https://store.public.blob.vercel-storage.com/shares/abc/plans/1F-1.pdf' },
      ],
    };

    const uploadedLevels: string[] = [];
    const prepared = await preparePlanFilesForShare(projWithPlans, async ({ level, name }) => {
      uploadedLevels.push(`${level}:${name}`);
      return `https://store.public.blob.vercel-storage.com/shares/${generated}/plans/${level}-mock.png`;
    });

    // Only inline data: plans are uploaded; already-hosted https:// plans are preserved without re-upload
    expect(uploadedLevels).toEqual(['GF:ground-floor.png']);
    expect(prepared.planFiles).toEqual([
      {
        level: 'GF',
        name: 'ground-floor.png',
        url: `https://store.public.blob.vercel-storage.com/shares/${generated}/plans/GF-mock.png`,
      },
      {
        level: '1F',
        name: 'first-floor.pdf',
        url: 'https://store.public.blob.vercel-storage.com/shares/abc/plans/1F-1.pdf',
      },
    ]);

    const mergedLib = mergeSharedLibraryState(
      {
        overrides: { 'fl-tile': { material: 140 } },
        custom: [{ id: 'cust-1', name: 'Local custom', category: 'Finishes', unit: 'm²', material: 50, labour: 30, custom: true }],
        deleted: [],
      },
      {
        overrides: { 'fl-tile': { material: 110 }, 'fl-oak': { material: 90 } },
        custom: [
          { id: 'cust-1', name: 'Duplicate id should not override', category: 'Finishes', unit: 'm²', material: 1, labour: 1, custom: true },
          { id: 'cust-shared', name: 'Shared marble', category: 'Finishes', unit: 'm²', material: 200, labour: 80, custom: true },
        ],
        deleted: [],
        quickRateOverrides: { 'q-basic': 950 },
      },
    );
    expect(mergedLib.overrides['fl-tile']).toEqual({ material: 140 });
    expect(mergedLib.overrides['fl-oak']).toEqual({ material: 90 });
    expect(mergedLib.custom.map((c) => c.id)).toEqual(['cust-1', 'cust-shared']);
    expect(mergedLib.quickRateOverrides).toEqual({ 'q-basic': 950 });
  });

  it('supports view PIN gating, versioned share URLs (V1/V2/V3), and local-vs-cloud sync evaluation', () => {
    const shareId = 'sample-lane-ab12cd34';
    expect(extractShareParamsFromSearch(`?share=${shareId}&v=3`)).toEqual({ shareId, version: 3 });
    expect(extractShareParamsFromSearch(`?share=${shareId}&v=0`)).toEqual({ shareId, version: undefined });
    expect(extractShareParamsFromSearch('?share=bad!id&v=2')).toEqual({ shareId: null, version: 2 });
    expect(buildShareUrl(shareId, 'https://example.vercel.app', '/', 3)).toBe(
      `https://example.vercel.app/?share=${encodeURIComponent(shareId)}&v=3`,
    );

    const lockedInfo: LockedShareInfo = {
      locked: true,
      shareId,
      addressHint: '12 Sample Lane',
      accessMode: 'edit',
      requiresPin: true,
      latestVersion: 2,
      versions: [
        { version: 1, savedBy: 'Owner', savedAt: '2026-11-15T10:00:00.000Z' },
        { version: 2, savedBy: 'Contractor', savedAt: '2026-11-15T11:00:00.000Z', note: 'Revised tiling' },
      ],
    };
    expect(isLockedShare(lockedInfo)).toBe(true);

    const settings = defaultSettings(MASTER);
    const localSynced: Project = {
      slug: 'sample-lane',
      address: '12 Sample Lane',
      mode: 'detailed',
      createdAt: '2026-11-15T09:00:00.000Z',
      updatedAt: '2026-11-15T10:00:00.000Z',
      settings,
      takeoff: { rooms: [newBlankRoom('GF', 1)] },
      shareId,
      shareAccess: 'edit',
      shareVersion: 1,
      shareUpdatedAt: '2026-11-15T10:00:00.000Z',
    };

    const cloudSame: SharedProjectRecord = {
      shareId,
      project: localSynced,
      accessMode: 'edit',
      requiresPin: true,
      createdAt: '2026-11-15T09:00:00.000Z',
      updatedAt: '2026-11-15T10:00:00.000Z',
      version: 1,
      latestVersion: 1,
      versions: [{ version: 1, savedBy: 'Owner', savedAt: '2026-11-15T10:00:00.000Z' }],
    };
    expect(isLockedShare(cloudSame)).toBe(false);
    expect(evaluateProjectSyncStatus(localSynced, cloudSame)).toBe('in_sync');

    const cloudNewer: SharedProjectRecord = {
      ...cloudSame,
      updatedAt: '2026-11-15T11:00:00.000Z',
      version: 2,
      latestVersion: 2,
      savedBy: 'Contractor',
    };
    expect(evaluateProjectSyncStatus(localSynced, cloudNewer)).toBe('cloud_newer_clean');

    const localEditedToo: Project = {
      ...localSynced,
      updatedAt: '2026-11-15T10:30:00.000Z',
    };
    expect(evaluateProjectSyncStatus(localEditedToo, cloudNewer)).toBe('diverged');
  });
});
