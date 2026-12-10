// Phase 21 M3 (Issue 2). Balanced five slot tab bar geometry.
//
// The pre Phase 21 bar pinned each pair of icons to the window edge from the
// design's 350pt viewBox (`DESIGN_OUTER_CENTER = 28`, `DESIGN_PAIR_CENTER = 52`),
// which on a real phone jammed both pairs into the outer corners and left a wide
// dead band either side of the centre FAB.
//
// The bar is now five slots in one row: two equal tab slots, a centred cradle slot
// for the FAB, then two more equal tab slots. The tab slots share the remaining
// width evenly, capped so a tablet does not drift them to the edges, and the whole
// row centres. Nothing is derived from a single device width, so the layout can
// never overflow: below the cap `rowWidth` equals the window width exactly, and
// above it the row centres with an even gutter.
//
// Kept pure and free of React Native imports so the targets are unit tested
// directly, without a renderer.
export const TAB_TARGET = 48;

// Widest a single tab slot may grow. Beyond this the row stops stretching and
// centres, so a tablet gets grouped tabs instead of four icons spread across it.
export const TAB_SLOT_MAX_WIDTH = 104;

// The centred cradle slot. Holds the 56pt FAB plus even clearance either side, and
// exists so no tab can ever sit under the notch.
export const FAB_SIZE = 56;
export const FAB_SLOT_WIDTH = FAB_SIZE + 16;

// Container height the bar draws into, excluding the device safe-area inset it is
// anchored above. PeachTabBar renders to exactly this value and screens inside the
// tabs group ask for their bottom clearance through bottomClearance.ts, so the bar
// and the space reserved for it can never drift.
export const TAB_BAR_HEIGHT = 96;

// Height the bar occupies measured from the screen's bottom edge: its own height
// plus the safe-area inset it sits above. This is what a bottom-docked control
// inside the tabs group has to clear.
export function tabBarOccupiedHeight(bottomInset: number): number {
  return TAB_BAR_HEIGHT + bottomInset;
}

export interface TabRowLayout {
  // Width of each of the four tab slots.
  slotWidth: number;
  // Width of the centred cradle slot between the two pairs.
  fabSlotWidth: number;
  // Even space outside the row once it stops stretching. Zero on any phone.
  gutter: number;
  // slot * 4 + fab slot. Never wider than the measured bar.
  rowWidth: number;
}

export function computeTabRowLayout(width: number): TabRowLayout {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 0;
  const wingBudget = Math.max(0, (safeWidth - FAB_SLOT_WIDTH) / 2);
  const rawSlot = wingBudget / 2;
  const slotWidth = Math.max(TAB_TARGET, Math.min(TAB_SLOT_MAX_WIDTH, rawSlot));
  const rowWidth = slotWidth * 4 + FAB_SLOT_WIDTH;
  return {
    slotWidth,
    fabSlotWidth: FAB_SLOT_WIDTH,
    gutter: Math.max(0, (safeWidth - rowWidth) / 2),
    rowWidth,
  };
}

// How much of the measured bar the four tab slots and the cradle actually claim.
// The remaining width is split evenly as the row gutter.
export function tabRowUsedWidth(layout: TabRowLayout): number {
  return layout.slotWidth * 4 + layout.fabSlotWidth;
}
