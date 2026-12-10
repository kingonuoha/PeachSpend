import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  computeTabRowLayout,
  FAB_SIZE,
  FAB_SLOT_WIDTH,
  TAB_BAR_HEIGHT,
  tabBarOccupiedHeight,
  TAB_SLOT_MAX_WIDTH,
  TAB_TARGET,
  tabRowUsedWidth,
} from './tabBarGeometry';

// Phase 21 M3 (Issue 2). The bar is five slots: two tab slots, a centred cradle
// slot, two tab slots. These assertions pin the balanced geometry that replaced the
// edge-pinned 28/52 design centres.
describe('tab bar five-slot geometry', () => {
  it('splits the phone width evenly across four tab slots and the cradle', () => {
    for (const width of [320, 390, 430]) {
      const layout = computeTabRowLayout(width);
      // The cradle slot is fixed, the remainder is shared by four equal tabs.
      const expectedSlot = (width - FAB_SLOT_WIDTH) / 4;
      expect(layout.slotWidth).toBeCloseTo(expectedSlot, 6);
      expect(layout.fabSlotWidth).toBe(FAB_SLOT_WIDTH);
      // The row claims the whole window, so there is no dead gutter on a phone.
      expect(layout.gutter).toBeCloseTo(0, 6);
      expect(tabRowUsedWidth(layout)).toBeCloseTo(width, 6);
    }
  });

  it('keeps every tab slot above the 48dp touch floor at every width', () => {
    for (const width of [320, 390, 430, 768]) {
      const layout = computeTabRowLayout(width);
      expect(layout.slotWidth).toBeGreaterThanOrEqual(TAB_TARGET);
      expect(layout.slotWidth).toBeGreaterThanOrEqual(48);
    }
  });

  it('never overflows the bar at 320, 390, 430 or a tablet width', () => {
    for (const width of [320, 390, 430, 768]) {
      const layout = computeTabRowLayout(width);
      expect(layout.gutter).toBeGreaterThanOrEqual(0);
      expect(tabRowUsedWidth(layout)).toBeLessThanOrEqual(width);
      // Symmetry: the gutter is the same on both sides by construction.
      expect(layout.rowWidth + layout.gutter * 2).toBeCloseTo(Math.max(width, layout.rowWidth), 6);
    }
  });

  it('caps the slot on a tablet so the tabs stay grouped instead of drifting to the edges', () => {
    const tablet = computeTabRowLayout(768);
    expect(tablet.slotWidth).toBe(TAB_SLOT_MAX_WIDTH);
    expect(tablet.gutter).toBeGreaterThan(0);
    expect(tabRowUsedWidth(tablet)).toBeLessThan(768);

    // Just below the cap the row still fills the window.
    const phone = computeTabRowLayout(430);
    expect(phone.slotWidth).toBeLessThan(TAB_SLOT_MAX_WIDTH);
    expect(phone.gutter).toBeCloseTo(0, 6);
  });

  it('holds the cradle slot wide enough for the FAB plus clearance both sides', () => {
    const layout = computeTabRowLayout(390);
    const clearance = (layout.fabSlotWidth - FAB_SIZE) / 2;
    expect(clearance).toBe(8);
    expect(layout.fabSlotWidth).toBeGreaterThan(FAB_SIZE);
  });

  it('treats a degenerate width as an empty bar rather than a negative slot', () => {
    for (const width of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      const layout = computeTabRowLayout(width);
      expect(Number.isFinite(layout.slotWidth)).toBe(true);
      expect(layout.slotWidth).toBeGreaterThanOrEqual(TAB_TARGET);
      expect(layout.gutter).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('tab bar occupied height', () => {
  it('is the bar container the bar draws, with the safe area added at the anchor', () => {
    // The value every screen inside the tabs group clears, so it is pinned here.
    expect(TAB_BAR_HEIGHT).toBe(96);
    expect(tabBarOccupiedHeight(0)).toBe(96);
    expect(tabBarOccupiedHeight(34)).toBe(130);
    expect(tabBarOccupiedHeight(0)).toBe(TAB_BAR_HEIGHT);
  });

  it('is consumed by the bar itself rather than copied as a literal', () => {
    // The bar must read the exported geometry, so a future change to
    // TAB_BAR_HEIGHT moves the bar and every screen's clearance together. A
    // reintroduced local container-height literal is exactly the drift this row
    // exists to remove, so the source is checked directly.
    const source = readFileSync(resolve(process.cwd(), 'components', 'navigation', 'PeachTabBar.tsx'), 'utf8');
    expect(source).toContain("from './tabBarGeometry'");
    expect(source).toContain('TAB_BAR_HEIGHT');
    expect(source).toContain('tabBarOccupiedHeight');
    expect(source).not.toMatch(/CONTAINER_HEIGHT\s*=/);
  });

  it('draws no SVG stroke around the notch, which is what produced the dark seam', () => {
    const source = readFileSync(resolve(process.cwd(), 'components', 'navigation', 'PeachTabBar.tsx'), 'utf8');
    // The chassis path carries a fill only. Any `stroke=` on it reintroduces the
    // 1px outline the owner reported against the dark theme.
    expect(source).not.toMatch(/<Path[\s\S]*?stroke=/);
  });
});
