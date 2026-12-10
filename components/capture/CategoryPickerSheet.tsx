import React from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native';
import { GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated from 'react-native-reanimated';
import { Check, ChevronLeft, Plus, Search, SearchX, X } from 'lucide-react-native';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { CategoryTints, Colors, Radii, Spacing, Typography } from '../../constants/tokens';
import { CATEGORY_COLOR_PALETTE } from '../../data/CategoryContracts';
import { useReduceMotion } from '../../hooks/useReduceMotion';
import { useSheetDragToDismiss } from '../../hooks/useSheetDragToDismiss';
import { useThemeStyles } from '../../hooks/useThemeStyles';
import { databaseService } from '../../services/DatabaseService';
import { CategoryGlyph, CATEGORY_ICON_PICKER } from './CategoryGlyph';

export interface CaptureCategory {
  id: string;
  title: string;
  icon_name?: string;
  /** Caller-formatted label under the tile: per-category amount, or a custom hint. */
  meta?: string;
}

export interface CategoryPickerGridProps {
  categories: CaptureCategory[];
  selectedId?: string;
  onSelect: (category: CaptureCategory) => void;
  /** Selection-only callers omit this. When present, renders the custom tile. */
  onRequestCustom?: () => void;
  customLabel?: string;
  customHint?: string;
  /** Optional override of the canonical empty-search body line. */
  emptyLabel?: string;
  /** Controlled search value. Omit to let the grid own its query state. */
  query?: string;
  onQueryChange?: (value: string) => void;
  /** Standalone grids render the search; the sheet renders it in its own fixed section. */
  showSearch?: boolean;
  /**
   * Renders the quick-create row on an empty search, pre-filled with the query.
   * Phase 21 M4 (Issue 4).
   */
  onCreateFromQuery?: (query: string) => void;
}

const TILE_SHADOW = {
  shadowColor: Colors.black,
  shadowOffset: { width: 0, height: 4 },
  shadowOpacity: 0.12,
  shadowRadius: 12,
  elevation: 3,
} as const;

const PRESS_SCALE = 0.95;
const SELECTED_SCALE = 1.05;
// Longest exit (the drag dismiss spring) plus a frame, so the Modal stays mounted
// through the slide instead of popping when the native animation is disabled.
const EXIT_HOLD_MS = 320;
// Four equal columns. The share is a static style on an outer wrapper, never a
// press-state callback, which is what collapsed the grid on Android/Fabric.
const COLUMN_WIDTH = '25%';

function pressFeedback() {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
}

function CategorySearchBar({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder: string }) {
  const ts = useThemeStyles();
  const [focused, setFocused] = React.useState(false);
  return (
    <View
      style={[
        styles.searchBar,
        { backgroundColor: ts.bg.elevated, borderColor: focused ? ts.raw.primary : 'transparent' },
      ]}
    >
      <Search size={16} color={ts.icon.muted} />
      <TextInput
        value={value}
        onChangeText={onChange}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        placeholder={placeholder}
        placeholderTextColor={ts.text.onSurfaceVariant}
        selectionColor={ts.raw.primary}
        style={[styles.searchInput, Typography.labelMd, { color: ts.text.onSurface }]}
        accessibilityLabel="Search categories"
        returnKeyType="search"
      />
      {value ? (
        <Pressable
          onPress={() => { pressFeedback(); onChange(''); }}
          accessibilityRole="button"
          accessibilityLabel="Clear category search"
          style={styles.searchClear}
        >
          <View style={[styles.searchClearDot, { backgroundColor: ts.bg.surfaceContainerHighest }]}>
            <X size={12} color={ts.icon.muted} />
          </View>
        </Pressable>
      ) : (
        <View style={styles.searchClear} />
      )}
    </View>
  );
}

function CategoryEmptyState({ query, emptyLabel, onCreateFromQuery }: { query: string; emptyLabel?: string; onCreateFromQuery?: (query: string) => void }) {
  const ts = useThemeStyles();
  return (
    <View style={styles.empty}>
      <View style={[styles.emptyIcon, { backgroundColor: ts.bg.primary10, borderColor: ts.border.primary20 }]}>
        <SearchX size={24} color={ts.raw.primary} />
      </View>
      <Text style={[Typography.labelBold, styles.emptyTitle, { color: ts.text.onSurface }]}>No category found</Text>
      <Text style={[Typography.labelMd, styles.emptyBody, { color: ts.text.onSurfaceVariant }]}>
        {emptyLabel ?? `No matching category for "${query}".`}
      </Text>
      {onCreateFromQuery && query.trim() ? (
        <Pressable
          onPress={() => { pressFeedback(); onCreateFromQuery(query.trim()); }}
          accessibilityRole="button"
          accessibilityLabel={`Create a category called ${query.trim()}`}
          style={[styles.emptyCreate, { backgroundColor: ts.bg.primary, borderColor: ts.raw.primary }]}
        >
          <Plus size={14} color={ts.text.white} strokeWidth={2.6} />
          <Text numberOfLines={1} style={[Typography.labelMd, styles.emptyCreateText, { color: ts.text.white }]}>
            {`Create "${query.trim()}"`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

// Canonical category selection surface: pill search, then a hard 4-column grid of
// tinted icon chips with label and meta. Selection only unless the caller supplies
// `onRequestCustom` or `onCreateFromQuery`.
export function CategoryPickerGrid({
  categories,
  selectedId,
  onSelect,
  onRequestCustom,
  customLabel = 'New',
  customHint = 'Category',
  emptyLabel,
  query,
  onQueryChange,
  showSearch = true,
  onCreateFromQuery,
}: CategoryPickerGridProps) {
  const [internalQuery, setInternalQuery] = React.useState('');
  const isControlled = query !== undefined;
  const value = isControlled ? query : internalQuery;
  const setValue = (next: string) => {
    if (isControlled) onQueryChange?.(next);
    else setInternalQuery(next);
  };
  const trimmed = value.trim().toLowerCase();
  const filtered = trimmed ? categories.filter((category) => category.title.toLowerCase().includes(trimmed)) : categories;

  return (
    <View>
      {showSearch ? (
        <View style={styles.searchWrap}>
          <CategorySearchBar value={value} onChange={setValue} placeholder="Search categories" />
        </View>
      ) : null}

      {filtered.length === 0 && !onRequestCustom ? (
        <CategoryEmptyState query={value} emptyLabel={emptyLabel} onCreateFromQuery={onCreateFromQuery} />
      ) : (
        <View style={styles.grid} accessibilityRole="radiogroup">
          {filtered.map((category) => (
            <View key={category.id} style={styles.gridCell}>
              <CategoryTile
                category={category}
                selected={category.id === selectedId}
                onPress={() => { pressFeedback(); onSelect(category); }}
              />
            </View>
          ))}
          {onRequestCustom ? (
            <View style={styles.gridCell}>
              <CustomTile label={customLabel} hint={customHint} onPress={() => { pressFeedback(); onRequestCustom(); }} />
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}

function CategoryTile({ category, selected, onPress }: { category: CaptureCategory; selected: boolean; onPress: () => void }) {
  const ts = useThemeStyles();
  const tint = CategoryTints[category.id as keyof typeof CategoryTints] ?? CategoryTints.other;
  const iconColor = ts.isDark ? tint.dark[1] : tint.light[1];
  const background = ts.isDark ? tint.dark[0] : tint.light[0];

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      accessibilityLabel={category.title}
      style={styles.tile}
    >
      {({ pressed }) => (
        <>
          <View
            pointerEvents="none"
            style={[
              styles.tileChip,
              { backgroundColor: background, transform: [{ scale: pressed ? PRESS_SCALE : selected ? SELECTED_SCALE : 1 }] },
              selected ? { borderWidth: 2, borderColor: ts.raw.primaryBorder } : null,
              selected && !ts.isDark ? TILE_SHADOW : null,
            ]}
          >
            <CategoryGlyph iconName={category.icon_name} size={24} color={iconColor} />
            {selected ? (
              <View
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                style={[styles.tileCheck, { backgroundColor: ts.raw.primary, borderColor: ts.isDark ? ts.raw.surface : Colors.white }]}
              >
                <Check size={11} color={Colors.white} strokeWidth={3} />
              </View>
            ) : null}
          </View>
          <Text
            numberOfLines={1}
            style={[
              Typography.labelMd,
              styles.tileLabel,
              { color: selected ? ts.raw.primary : ts.text.onSurface, fontFamily: selected ? 'Manrope_700Bold' : 'Manrope_500Medium' },
            ]}
          >
            {category.title}
          </Text>
          {category.meta ? (
            <Text numberOfLines={1} style={[Typography.micro, styles.tileMeta, { color: ts.text.onSurfaceVariant }]}>{category.meta}</Text>
          ) : null}
        </>
      )}
    </Pressable>
  );
}

function CustomTile({ label, hint, onPress }: { label: string; hint: string; onPress: () => void }) {
  const ts = useThemeStyles();
  const tint = CategoryTints.other;
  const iconColor = ts.isDark ? tint.dark[1] : tint.light[1];
  const background = ts.isDark ? tint.dark[0] : tint.light[0];

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${label} ${hint}`}
      style={styles.tile}
    >
      {({ pressed }) => (
        <>
          <View
            pointerEvents="none"
            style={[
              styles.tileChip,
              {
                backgroundColor: background,
                borderWidth: 1,
                borderStyle: 'dashed',
                borderColor: ts.text.onSurfaceVariant,
                transform: [{ scale: pressed ? PRESS_SCALE : 1 }],
              },
              ts.isDark ? null : TILE_SHADOW,
            ]}
          >
            <Plus size={24} color={iconColor} strokeWidth={2} />
          </View>
          <Text numberOfLines={1} style={[Typography.labelMd, styles.tileLabel, { color: ts.text.onSurface, fontFamily: 'Manrope_500Medium' }]}>
            {label}
          </Text>
          <Text numberOfLines={1} style={[Typography.micro, styles.tileMeta, { color: ts.text.onSurfaceVariant }]}>{hint}</Text>
        </>
      )}
    </Pressable>
  );
}

// Inline creation. It is a mode of the same sheet rather than a second surface, so
// the user never leaves the entry form to add a category.
function CreateCategoryPanel({
  initialTitle,
  saving,
  error,
  onCancel,
  onCreate,
}: {
  initialTitle: string;
  saving: boolean;
  error: string | null;
  onCancel: () => void;
  onCreate: (input: { title: string; iconName: string; color: string }) => void;
}) {
  const ts = useThemeStyles();
  const [title, setTitle] = React.useState(initialTitle);
  const [iconName, setIconName] = React.useState<string>('tag');
  const [color, setColor] = React.useState<string>(CATEGORY_COLOR_PALETTE[0]);
  const trimmed = title.trim();
  const canCreate = trimmed.length > 0 && !saving;

  return (
    <View style={styles.createPanel}>
      <View style={styles.createHeader}>
        <Pressable
          onPress={onCancel}
          accessibilityRole="button"
          accessibilityLabel="Back to category list"
          hitSlop={8}
          style={styles.createBack}
        >
          <ChevronLeft size={18} color={ts.icon.default} />
        </Pressable>
        <Text accessibilityRole="header" style={[Typography.headlineMd, styles.createTitle, { color: ts.text.onSurface }]} numberOfLines={1}>
          New Category
        </Text>
      </View>

      <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled" style={{ flexShrink: 1 }}>
        <View style={styles.createBody}>
          <View style={styles.createField}>
            <Text style={[Typography.micro, styles.createLabel, { color: ts.text.onSurfaceVariant }]}>Name</Text>
            <TextInput
              value={title}
              onChangeText={setTitle}
              placeholder="Category name"
              placeholderTextColor={ts.text.onSurfaceVariant}
              selectionColor={ts.raw.primary}
              accessibilityLabel="New category name"
              returnKeyType="done"
              style={[styles.createInput, Typography.bodyBold, { color: ts.text.onSurface, backgroundColor: ts.bg.screen, borderColor: error ? ts.raw.danger : ts.border.card }]}
            />
            {error ? <Text style={[Typography.micro, { color: ts.text.error }]}>{error}</Text> : null}
          </View>

          <View style={styles.createField}>
            <Text style={[Typography.micro, styles.createLabel, { color: ts.text.onSurfaceVariant }]}>Icon</Text>
            <View accessibilityRole="radiogroup" style={styles.iconGrid}>
              {CATEGORY_ICON_PICKER.map(name => {
                const selected = iconName === name;
                return (
                  <View key={name} style={styles.iconCell}>
                    <Pressable
                      onPress={() => { void Haptics.selectionAsync(); setIconName(name); }}
                      accessibilityRole="radio"
                      accessibilityState={{ selected }}
                      accessibilityLabel={`Icon ${name}`}
                      style={[
                        styles.iconButton,
                        {
                          backgroundColor: selected ? ts.bg.primary10 : ts.bg.screen,
                          borderColor: selected ? ts.raw.primaryBorder : ts.border.card,
                        },
                      ]}
                    >
                      <CategoryGlyph iconName={name} size={18} color={selected ? ts.raw.primary : ts.icon.muted} />
                    </Pressable>
                  </View>
                );
              })}
            </View>
          </View>

          <View style={styles.createField}>
            <Text style={[Typography.micro, styles.createLabel, { color: ts.text.onSurfaceVariant }]}>Colour</Text>
            <View accessibilityRole="radiogroup" style={styles.swatchRow}>
              {CATEGORY_COLOR_PALETTE.map(swatch => {
                const selected = color === swatch;
                return (
                  <Pressable
                    key={swatch}
                    onPress={() => { void Haptics.selectionAsync(); setColor(swatch); }}
                    accessibilityRole="radio"
                    accessibilityState={{ selected }}
                    accessibilityLabel={`Colour ${swatch}`}
                    style={[styles.swatch, { backgroundColor: swatch, borderColor: selected ? ts.raw.onSurface : 'transparent' }]}
                  >
                    {selected ? <Check size={12} color={ts.raw.onSurface} strokeWidth={3} /> : null}
                  </Pressable>
                );
              })}
            </View>
          </View>
        </View>
      </ScrollView>

      <Pressable
        onPress={() => { if (canCreate) { pressFeedback(); onCreate({ title: trimmed, iconName, color }); } }}
        disabled={!canCreate}
        accessibilityRole="button"
        accessibilityLabel="Create and select this category"
        accessibilityState={{ disabled: !canCreate, busy: saving }}
        style={[styles.createSubmit, { backgroundColor: ts.bg.primary, opacity: canCreate ? 1 : 0.5 }]}
      >
        <Text style={[Typography.labelBold, { color: ts.text.white }]}>
          {saving ? 'Creating...' : 'Create and Select'}
        </Text>
      </Pressable>
    </View>
  );
}

type FlowType = 'expense' | 'income';

interface CategoryPickerSheetProps extends CategoryPickerGridProps {
  visible: boolean;
  onClose: () => void;
  /** Which capture flow invoked the picker; tints the type badge and accent. */
  flowType?: FlowType;
  /** Live origin context, e.g. the merchant or income source. */
  originLabel?: string;
  /** Live caller-formatted amount, e.g. `formatCurrency(amount, currency)`. */
  originAmount?: string;
  /**
   * Receives the newly created category so the host can add it to its own list and
   * select it. The sheet performs the write through `databaseService.addCategory`.
   */
  onCategoryCreated?: (category: CaptureCategory) => void;
}

export function CategoryPickerSheet({ visible, onClose, flowType = 'expense', originLabel, originAmount, onCategoryCreated, ...grid }: CategoryPickerSheetProps) {
  const ts = useThemeStyles();
  const insets = useSafeAreaInsets();
  const reduceMotion = useReduceMotion();
  const { height } = useWindowDimensions();
  const [query, setQuery] = React.useState('');
  const [wasVisible, setWasVisible] = React.useState(visible);
  const [isMounted, setIsMounted] = React.useState(visible);
  const [createTitle, setCreateTitle] = React.useState<string | null>(null);
  const [creating, setCreating] = React.useState(false);
  const [createError, setCreateError] = React.useState<string | null>(null);

  // Reset the search and the create mode when the sheet transitions closed, without
  // setState in an effect body: derive on the visible edge during render.
  if (visible !== wasVisible) {
    setWasVisible(visible);
    if (!visible) {
      if (query) setQuery('');
      if (createTitle !== null) setCreateTitle(null);
      if (createError) setCreateError(null);
    }
    if (visible) setIsMounted(true);
  }

  const isIncome = flowType === 'income';
  const accentColor = isIncome ? ts.raw.successText : ts.text.primary;
  const badgeBackground = isIncome ? ts.raw.successContainer : ts.raw.purple100;
  const maxSheetHeight = Math.min(height * 0.92, 760);
  const maxGridHeight = Math.min(height * 0.5, 380);

  const { translateY, pan, sheetStyle, backdropStyle } = useSheetDragToDismiss({
    height: maxSheetHeight,
    visible,
    reduceMotion,
    onDismiss: onClose,
  });

  React.useEffect(() => {
    if (visible || !isMounted) return;
    const alreadyOffScreen = translateY.get() >= maxSheetHeight;
    const timer = setTimeout(() => setIsMounted(false), reduceMotion || alreadyOffScreen ? 0 : EXIT_HOLD_MS);
    return () => clearTimeout(timer);
  }, [visible, isMounted, reduceMotion, translateY, maxSheetHeight]);

  const handleClose = () => {
    setQuery('');
    setCreateTitle(null);
    setCreateError(null);
    onClose();
  };

  const openCreate = (prefill: string) => {
    setCreateError(null);
    setCreateTitle(prefill);
  };

  const submitCreate = async (input: { title: string; iconName: string; color: string }) => {
    // A name that already exists selects the real row instead of inserting a second
    // category with the same title. The comparison is case and space insensitive so
    // "Coffee" and " coffee " cannot produce two rows.
    const normalized = input.title.trim().toLowerCase();
    const existing = grid.categories.find(category => category.title.trim().toLowerCase() === normalized);
    if (existing) {
      onCategoryCreated?.(existing);
      setCreateTitle(null);
      handleClose();
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const id = await databaseService.addCategory(input.title, input.iconName, input.color);
      const created: CaptureCategory = { id, title: input.title, icon_name: input.iconName };
      onCategoryCreated?.(created);
      setCreateTitle(null);
      handleClose();
    } catch {
      setCreateError('Could not create this category. Try a different name.');
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setCreating(false);
    }
  };

  return (
    <Modal visible={isMounted} transparent animationType="none" onRequestClose={handleClose}>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <View style={styles.sheetRoot} accessibilityViewIsModal>
          <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, backdropStyle, { backgroundColor: ts.bg.overlay }]} />
          <Pressable style={{ flex: 1 }} onPress={handleClose} accessibilityRole="button" accessibilityLabel="Dismiss category picker" />
          <Animated.View
            accessibilityLabel="Category picker"
            style={[
              sheetStyle,
              {
                width: '100%',
                maxWidth: 640,
                alignSelf: 'center',
                maxHeight: maxSheetHeight,
                backgroundColor: ts.raw.surface,
                borderTopLeftRadius: Radii.xl,
                borderTopRightRadius: Radii.xl,
                borderTopWidth: 1,
                borderColor: ts.border.card,
                paddingTop: Spacing.s3,
                overflow: 'hidden',
              },
            ]}
          >
            <GestureDetector gesture={pan}>
              <View>
                <View style={styles.handleRow}>
                  <View style={[styles.handle, { backgroundColor: ts.raw.outline }]} />
                </View>

                <View style={[styles.header, { borderBottomColor: ts.border.subtle }]}>
                  <View style={styles.headerText}>
                    <View style={styles.headerTitleRow}>
                      <Text style={[Typography.headlineMd, { color: ts.text.onSurface }]}>
                        {createTitle !== null ? 'New Category' : 'Select Category'}
                      </Text>
                      {createTitle === null ? (
                        <View style={[styles.badge, { backgroundColor: badgeBackground }]}>
                          <Text style={[Typography.micro, styles.badgeText, { color: accentColor }]}>{isIncome ? 'Income' : 'Expense'}</Text>
                        </View>
                      ) : null}
                    </View>
                    {originLabel ? (
                      <Text numberOfLines={2} style={[Typography.labelMd, styles.headerSub, { color: ts.text.onSurfaceVariant }]}>
                        Choose category for <Text style={{ fontFamily: 'Manrope_600SemiBold', color: accentColor }}>{originLabel}{originAmount ? ` (${originAmount})` : ''}</Text>
                      </Text>
                    ) : null}
                  </View>
                  <Pressable
                    onPress={() => { pressFeedback(); handleClose(); }}
                    accessibilityRole="button"
                    accessibilityLabel="Close category picker"
                    style={[styles.close, { backgroundColor: ts.bg.surfaceContainerHighest, borderColor: ts.border.card }]}
                  >
                    <X size={16} color={ts.icon.muted} />
                  </Pressable>
                </View>
              </View>
            </GestureDetector>

            {createTitle !== null ? (
              <CreateCategoryPanel
                initialTitle={createTitle}
                saving={creating}
                error={createError}
                onCancel={() => { setCreateTitle(null); setCreateError(null); }}
                onCreate={(input) => { void submitCreate(input); }}
              />
            ) : (
              <>
                <View style={[styles.searchSection, { borderBottomColor: ts.border.subtle, backgroundColor: ts.bg.screen }]}>
                  <CategorySearchBar value={query} onChange={setQuery} placeholder="Search categories" />
                </View>

                <ScrollView
                  showsVerticalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  style={{ flexShrink: 1, maxHeight: maxGridHeight }}
                  contentContainerStyle={styles.gridScroll}
                >
                  <CategoryPickerGrid
                    {...grid}
                    query={query}
                    onQueryChange={setQuery}
                    showSearch={false}
                    onRequestCustom={onCategoryCreated ? () => openCreate(query.trim()) : undefined}
                    onCreateFromQuery={onCategoryCreated ? openCreate : undefined}
                    onSelect={grid.onSelect}
                  />
                </ScrollView>
              </>
            )}

            {/* The footer clears the Android gesture pill through the real inset. */}
            <View style={[styles.footer, { backgroundColor: ts.bg.screen, borderTopColor: ts.border.subtle, paddingBottom: Math.max(Spacing.s3, insets.bottom) }]}>
              <Text style={[Typography.micro, styles.footerText, { color: ts.text.onSurfaceVariant }]} numberOfLines={2}>
                {grid.categories.length} {grid.categories.length === 1 ? 'category' : 'categories'} available
              </Text>
              {onCategoryCreated && createTitle === null ? (
                <Pressable
                  onPress={() => { pressFeedback(); openCreate(query.trim()); }}
                  accessibilityRole="button"
                  accessibilityLabel="Create a new category"
                  style={styles.footerAction}
                >
                  <Plus size={14} color={ts.text.primary} strokeWidth={2.6} />
                  <Text style={[Typography.micro, styles.footerActionText, { color: ts.text.primary }]}>New Category</Text>
                </Pressable>
              ) : null}
            </View>
          </Animated.View>
        </View>
      </GestureHandlerRootView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  sheetRoot: { flex: 1, justifyContent: 'flex-end' },
  handleRow: { alignItems: 'center', paddingBottom: Spacing.s1 },
  handle: { width: 40, height: 4, borderRadius: Radii.full },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.s3,
    paddingHorizontal: Spacing.s5,
    paddingTop: Spacing.s1,
    paddingBottom: Spacing.s3,
    borderBottomWidth: 1,
  },
  headerText: { flex: 1, minWidth: 0 },
  headerTitleRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s2, flexWrap: 'wrap' },
  headerSub: { marginTop: 2 },
  badge: { paddingHorizontal: Spacing.s2, paddingVertical: 2, borderRadius: Radii.full },
  badgeText: { fontFamily: 'Manrope_700Bold', textTransform: 'uppercase' },
  close: {
    width: 44,
    height: 44,
    borderRadius: Radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  searchSection: { paddingHorizontal: Spacing.s5, paddingVertical: Spacing.s3, borderBottomWidth: 1 },
  searchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 44,
    borderRadius: Radii.full,
    borderWidth: 1,
    paddingLeft: Spacing.s3,
  },
  searchInput: { flex: 1, marginLeft: Spacing.s2 },
  searchClear: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  searchClearDot: { width: 20, height: 20, borderRadius: Radii.full, alignItems: 'center', justifyContent: 'center' },
  searchWrap: { marginBottom: Spacing.s4 },
  gridScroll: { paddingHorizontal: Spacing.s5, paddingVertical: Spacing.s4 },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  // Static column share. Every tile lives in one of these, so the row is spaced by
  // the layout engine and never by a press state.
  gridCell: { width: COLUMN_WIDTH, alignItems: 'center', paddingHorizontal: Spacing.s1, marginBottom: Spacing.s4 },
  tile: { alignItems: 'center', width: '100%' },
  tileChip: {
    width: 56,
    height: 56,
    borderRadius: Radii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tileCheck: {
    position: 'absolute',
    top: -6,
    right: -6,
    width: 20,
    height: 20,
    borderRadius: Radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tileLabel: { marginTop: Spacing.s1, maxWidth: '100%', textAlign: 'center' },
  tileMeta: { maxWidth: '100%', textAlign: 'center' },
  empty: { alignItems: 'center', paddingVertical: Spacing.s8, paddingHorizontal: Spacing.s4 },
  emptyIcon: {
    width: 56,
    height: 56,
    borderRadius: Radii.md,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: Spacing.s3,
  },
  emptyTitle: { textAlign: 'center' },
  emptyBody: { textAlign: 'center', marginTop: Spacing.s1, maxWidth: 240 },
  emptyCreate: {
    marginTop: Spacing.s4,
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.s2,
    minHeight: 44,
    paddingHorizontal: Spacing.s4,
    borderRadius: Radii.full,
    borderWidth: 1,
    maxWidth: '100%',
  },
  emptyCreateText: { flexShrink: 1, fontFamily: 'Manrope_700Bold' },
  createPanel: { flexShrink: 1, paddingHorizontal: Spacing.s5, paddingTop: Spacing.s3, gap: Spacing.s3 },
  createHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s2 },
  createBack: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  createTitle: { flex: 1, minWidth: 0 },
  createBody: { gap: Spacing.s4 },
  createField: { gap: Spacing.s2 },
  createLabel: { fontFamily: 'Manrope_600SemiBold', textTransform: 'uppercase' },
  createInput: {
    minHeight: 44,
    borderRadius: Radii.md,
    borderWidth: 1,
    paddingHorizontal: Spacing.s3,
    paddingVertical: Spacing.s2,
  },
  iconGrid: { flexDirection: 'row', flexWrap: 'wrap' },
  // Static cell share, same rule as the category grid.
  // Six per row keeps every icon button at the 44pt floor down to a 320pt window:
  // (320 - 40 of sheet padding) / 6 is 46.7.
  iconCell: { width: '16.6667%', alignItems: 'center', paddingVertical: 2 },
  iconButton: {
    width: 44,
    height: 44,
    borderRadius: Radii.sm,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  swatchRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.s2 },
  swatch: {
    width: 40,
    height: 40,
    borderRadius: Radii.full,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  createSubmit: {
    minHeight: 52,
    borderRadius: Radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: Spacing.s2,
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.s2,
    paddingHorizontal: Spacing.s5,
    paddingTop: Spacing.s2,
    borderTopWidth: 1,
  },
  footerText: { flexShrink: 1 },
  footerAction: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s1, minHeight: 44 },
  footerActionText: { fontFamily: 'Manrope_700Bold' },
});
