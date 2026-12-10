import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Check, Plus, Search, X } from 'lucide-react-native';
import * as Haptics from 'expo-haptics';

import { Radii, Spacing, Typography } from '../../constants/tokens';
import { useThemeStyles } from '../../hooks/useThemeStyles';
import { ScalePressable } from '../ui/ScalePressable';

// Phase 21 M4 (Issue 6). A searchable combobox over the user's own merchant and
// income-source history.
//
// Two rules shape it:
//   1. The typed value is the value. Picking a past name fills the field; typing a
//      new one is never blocked, so a first-time store needs no ceremony.
//   2. The list comes only from `loadHistory`, which the screens wire to
//      `databaseService.getDistinctMerchants()` / `getDistinctIncomeSources()`. When
//      that read is empty or fails, the field says so instead of inventing entries.

const MAX_SUGGESTIONS = 6;

export interface MerchantHistoryInputProps {
  value: string;
  onChangeText: (value: string) => void;
  /** Reads the ranked history. Rejections are reported as an unavailable list. */
  loadHistory: () => Promise<string[]>;
  placeholder: string;
  accessibilityLabel: string;
  /** Called when the field gains focus, so the host can dismiss the numpad. */
  onFocus?: () => void;
  onBlur?: () => void;
  leadingIcon?: React.ReactNode;
  autoFocus?: boolean;
  returnKeyType?: 'done' | 'next';
  onSubmitEditing?: () => void;
}

export function MerchantHistoryInput({
  value,
  onChangeText,
  loadHistory,
  placeholder,
  accessibilityLabel,
  onFocus,
  onBlur,
  leadingIcon,
  autoFocus = false,
  returnKeyType = 'next',
  onSubmitEditing,
}: MerchantHistoryInputProps) {
  const ts = useThemeStyles();
  const inputRef = useRef<TextInput>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [historyFailed, setHistoryFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let active = true;
    void loadHistory()
      .then(names => {
        if (!active) return;
        setHistory(names);
        setHistoryFailed(false);
        setLoaded(true);
      })
      .catch(() => {
        if (!active) return;
        setHistory([]);
        setHistoryFailed(true);
        setLoaded(true);
      });
    return () => { active = false; };
  }, [loadHistory]);

  const query = value.trim().toLowerCase();
  const matches = query
    ? history.filter(name => name.toLowerCase().includes(query))
    : history;
  // A name that only differs by case from a stored one is already in the list, so
  // the "use this" row would be a duplicate of a real row rather than a new store.
  const isNewName = query.length > 0 && !history.some(name => name.toLowerCase() === query);
  const visible = matches.slice(0, MAX_SUGGESTIONS);

  const handleFocus = useCallback(() => {
    setOpen(true);
    onFocus?.();
  }, [onFocus]);

  const handleBlur = useCallback(() => {
    onBlur?.();
  }, [onBlur]);

  const pick = useCallback((name: string) => {
    void Haptics.selectionAsync();
    onChangeText(name);
    setOpen(false);
    inputRef.current?.blur();
  }, [onChangeText]);

  const closeList = useCallback(() => {
    setOpen(false);
    inputRef.current?.blur();
  }, []);

  const showList = open && loaded && (visible.length > 0 || isNewName || historyFailed);

  return (
    <View>
      <View style={[styles.inputRow, { backgroundColor: ts.bg.screen, borderColor: showList ? ts.raw.primary : 'transparent' }]}>
        {leadingIcon}
        <TextInput
          ref={inputRef}
          value={value}
          onChangeText={onChangeText}
          onFocus={handleFocus}
          onBlur={handleBlur}
          placeholder={placeholder}
          placeholderTextColor={ts.text.onSurfaceVariant}
          selectionColor={ts.raw.primary}
          accessibilityLabel={accessibilityLabel}
          autoFocus={autoFocus}
          returnKeyType={returnKeyType}
          onSubmitEditing={() => { setOpen(false); onSubmitEditing?.(); }}
          style={[styles.input, Typography.bodyBold, { color: ts.text.onSurface }]}
        />
        {value.length > 0 ? (
          <ScalePressable
            haptic={false}
            accessibilityRole="button"
            accessibilityLabel="Clear name"
            onPress={() => { onChangeText(''); inputRef.current?.focus(); }}
            style={styles.clear}
          >
            <X size={16} color={ts.text.onSurfaceVariant} />
          </ScalePressable>
        ) : null}
      </View>

      {showList ? (
        <View style={[styles.list, { backgroundColor: ts.bg.elevated, borderColor: ts.border.card }]}>
          {historyFailed ? (
            <Text style={[Typography.micro, styles.empty, { color: ts.text.onSurfaceVariant }]}>
              Saved names could not be loaded. You can still type a new one.
            </Text>
          ) : null}

          {visible.map(name => (
            <Pressable
              key={name}
              accessibilityRole="button"
              accessibilityLabel={`Use ${name}`}
              onPress={() => pick(name)}
              style={({ pressed }) => [
                styles.row,
                pressed ? { backgroundColor: ts.bg.surfaceContainerHighest } : null,
              ]}
            >
              <Search size={14} color={ts.icon.muted} />
              <Text numberOfLines={1} style={[Typography.labelMd, styles.rowLabel, { color: ts.text.onSurface }]}>
                {name}
              </Text>
              {name.toLowerCase() === query ? <Check size={14} color={ts.text.primary} /> : null}
            </Pressable>
          ))}

          {isNewName ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Use the new name ${value.trim()}`}
              onPress={() => pick(value.trim())}
              style={({ pressed }) => [
                styles.row,
                styles.newRow,
                { borderTopColor: ts.border.subtle },
                pressed ? { backgroundColor: ts.bg.surfaceContainerHighest } : null,
              ]}
            >
              <Plus size={14} color={ts.text.primary} />
              <Text numberOfLines={1} style={[Typography.labelMd, styles.rowLabel, { color: ts.text.primary }]}>
                {`Use "${value.trim()}"`}
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close the saved names list"
            onPress={closeList}
            style={[styles.closeRow, { borderTopColor: ts.border.subtle }]}
          >
            <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant }]}>Close</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.s3,
    borderRadius: Radii.lg,
    borderWidth: 1,
    paddingHorizontal: Spacing.s4,
    paddingVertical: Spacing.s2,
    minHeight: 44,
  },
  input: { flex: 1, minWidth: 0, paddingVertical: Spacing.s2 },
  clear: { paddingHorizontal: Spacing.s2, minHeight: 44, justifyContent: 'center' },
  // The suggestion list is part of the layout rather than an absolute overlay, so
  // it can never cover the field below it or escape the form's scroll bounds.
  list: {
    marginTop: Spacing.s2,
    borderWidth: 1,
    borderRadius: Radii.md,
    paddingHorizontal: Spacing.s2,
    paddingVertical: Spacing.s1,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.s2,
    minHeight: 44,
    paddingHorizontal: Spacing.s2,
    borderRadius: Radii.sm,
  },
  newRow: { borderTopWidth: 1, marginTop: Spacing.s1, paddingTop: Spacing.s1 },
  rowLabel: { flex: 1, minWidth: 0 },
  empty: { paddingHorizontal: Spacing.s2, paddingVertical: Spacing.s2 },
  closeRow: { minHeight: 40, alignItems: 'center', justifyContent: 'center', borderTopWidth: 1 },
});
