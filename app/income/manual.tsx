import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Briefcase, Calendar, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Mic } from 'lucide-react-native';
import { format, isToday } from 'date-fns';
import DateTimePicker from '@react-native-community/datetimepicker';
import * as Haptics from 'expo-haptics';

import { useThemeStyles } from '../../hooks/useThemeStyles';
import { useReduceMotion } from '../../hooks/useReduceMotion';
import { CategoryTints, Radii, Spacing, Typography } from '../../constants/tokens';
import { Motion } from '../../constants/motion';
import { useSettings } from '../../components/ui/SettingsProvider';
import { useToast } from '../../components/ui/ToastProvider';
import { PeachButton } from '../../components/ui/PeachButton';
import { ScalePressable } from '../../components/ui/ScalePressable';
import { DockedNumpad } from '../../components/capture/DockedNumpad';
import { DateTimeFieldSheet } from '../../components/capture/DateTimeFieldSheet';
import { useDateTimeFieldControl } from '../../components/capture/useDateTimeFieldControl';
import { CategoryGlyph } from '../../components/capture/CategoryGlyph';
import { EntryCurrencyPicker } from '../../components/capture/EntryCurrencyPicker';
import { CategoryPickerSheet, type CaptureCategory } from '../../components/capture/CategoryPickerSheet';
import { RecurringScheduleSection } from '../../components/capture/RecurringScheduleSection';
import { MerchantHistoryInput } from '../../components/capture/MerchantHistoryInput';
import { DuplicateWarningModal } from '../../components/expense/DuplicateWarningModal';
import { databaseService } from '../../services/DatabaseService';
import { notificationService } from '../../services/NotificationService';
import { logger } from '../../utils/logger';
import { useAchievements } from '../../components/ui/AchievementProvider';
import { formatCurrency } from '../../utils/currency';
import { clampTransactionDate, isFutureTransactionDate } from '../../utils/transactionDate';
import { incomeDisplayName } from '../../utils/displayName';
import { formatRecurrenceDays, type RecurrenceInterval } from '../../data/RecurringContracts';
import { resolveIncomeSave, runCaptureSideEffects, type DuplicateMatch } from '../../data';

const MAX_INT_DIGITS = 7;
const CURSOR_HEIGHT = 32;

export default function IncomeEntryScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{
    origin?: string;
    amount?: string;
    source?: string;
    note?: string;
    category?: string;
    date?: string;
    transcript?: string;
    uncertain?: string;
  }>();
  const ts = useThemeStyles();
  const insets = useSafeAreaInsets();
  const reduceMotion = useReduceMotion();
  const { currency, getCurrencySymbol, conversionRates } = useSettings();
  const { showToast } = useToast();
  const { checkForNewAchievements } = useAchievements();

  // Phase 21 M7. A voice draft arrives as prefill params and is always reviewed here
  // before it can be saved.
  const voiceTranscript = typeof params.transcript === 'string' && params.transcript.trim()
    ? params.transcript.trim()
    : null;
  const uncertainFields = useMemo(() => {
    const raw = typeof params.uncertain === 'string' ? params.uncertain : '';
    return new Set(raw.split(',').map(value => value.trim().toLowerCase()).filter(Boolean));
  }, [params.uncertain]);

  const [amount, setAmount] = useState(() => {
    const seeded = typeof params.amount === 'string' ? Number.parseFloat(params.amount) : Number.NaN;
    return Number.isFinite(seeded) && seeded > 0 ? seeded.toFixed(2) : '0.00';
  });
  const [source, setSource] = useState(() => (typeof params.source === 'string' ? params.source : ''));
  const [note, setNote] = useState(() => (typeof params.note === 'string' ? params.note : ''));
  const [selectedCategory, setSelectedCategory] = useState<CaptureCategory | null>(null);
  const [categories, setCategories] = useState<CaptureCategory[]>([]);
  const [categoryLoadFailed, setCategoryLoadFailed] = useState(false);
  const [isCategoryPickerVisible, setCategoryPickerVisible] = useState(false);
  const [isRecurring, setRecurring] = useState(false);
  const [recurrenceInterval, setRecurrenceInterval] = useState<RecurrenceInterval>('monthly');
  const [recurrenceDays, setRecurrenceDays] = useState<number[]>([]);
  const [selectedCurrency, setSelectedCurrency] = useState(currency);
  const [duplicateWarning, setDuplicateWarning] = useState<DuplicateMatch | null>(null);
  const [saving, setSaving] = useState<'idle' | 'checking' | 'saving'>('idle');
  const [saveFailed, setSaveFailed] = useState(false);
  const [hasAttemptedSave, setHasAttemptedSave] = useState(false);
  // DEC-11-01, identical to the expense screen: the amount card owns the bottom until
  // another control takes focus.
  const [isAmountActive, setAmountActive] = useState(true);
  const [isCurrencySheetOpen, setCurrencySheetOpen] = useState(false);
  const [isTranscriptExpanded, setTranscriptExpanded] = useState(false);
  // The date and time control is one shared implementation with the expense form.
  const {
    platform: dateTimePlatform,
    value: enteredDate,
    field: dateTimeField,
    open: openDateTimeField,
    dismiss: dismissDateTimeField,
    done: doneDateTimeField,
    switchMode: selectDateTimeMode,
    handleChange: handleDateChange,
  } = useDateTimeFieldControl(
    typeof params.date === 'string' && Number.isFinite(Number(params.date)) ? new Date(Number(params.date)) : undefined,
  );
  const noteInputRef = useRef<TextInput>(null);
  const scrollRef = useRef<ScrollView>(null);
  const amountAnchorY = useRef(0);
  const categoryAnchorY = useRef(0);
  const recurringAnchorY = useRef(0);

  // The user's currency may resolve after the provider loads. Track whether the
  // picker was touched so a real manual choice is never clobbered.
  const currencyTouched = useRef(false);
  useEffect(() => {
    if (!currencyTouched.current) setSelectedCurrency(currency);
  }, [currency]);

  const enterOpacity = useSharedValue(reduceMotion ? 1 : 0);
  const enterOffset = useSharedValue(reduceMotion ? 0 : 16);
  const cursorOpacity = useSharedValue(1);

  useEffect(() => {
    if (reduceMotion) {
      enterOpacity.value = 1;
      enterOffset.value = 0;
    } else {
      enterOpacity.value = withTiming(1, Motion.timing.reveal);
      enterOffset.value = withTiming(0, Motion.timing.reveal);
    }
    // Shared values are stable refs; writing them here is intentional.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reduceMotion]);

  useEffect(() => {
    if (reduceMotion) {
      cursorOpacity.value = 1;
      return;
    }
    cursorOpacity.value = withRepeat(
      withSequence(
        withTiming(0.25, { duration: Motion.duration.loop }),
        withTiming(1, { duration: Motion.duration.loop }),
      ),
      -1,
      true,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reduceMotion]);

  const loadCategories = useCallback(async () => {
    try {
      const items = await databaseService.getCategories();
      setCategories(items);
      setCategoryLoadFailed(false);
      if (typeof params.category === 'string') {
        const preselected = items.find(category => category.id === params.category) ?? null;
        if (preselected) setSelectedCategory(preselected);
      }
    } catch {
      setCategoryLoadFailed(true);
    }
  }, [params.category]);

  useEffect(() => {
    const timer = setTimeout(() => { void loadCategories(); }, 0);
    return () => clearTimeout(timer);
  }, [loadCategories]);

  const enterStyle = useAnimatedStyle(() => ({
    opacity: enterOpacity.value,
    transform: [{ translateY: enterOffset.value }],
  }));

  const cursorStyle = useAnimatedStyle(() => ({ opacity: cursorOpacity.value }));

  const parsedAmount = parseFloat(amount) || 0;
  const amountValid = parsedAmount > 0;
  const categoryValid = selectedCategory !== null;
  const customDaysInvalid = isRecurring && recurrenceInterval === 'custom' && recurrenceDays.length === 0;
  const busy = saving !== 'idle';

  const symbol = getCurrencySymbol(selectedCurrency);
  const dateLabel = `${isToday(enteredDate) ? 'Today' : format(enteredDate, 'EEE, MMM d')} · ${format(enteredDate, 'h:mm a')}`;
  const amountUncertain = uncertainFields.has('amount');
  // The voice contract names an income source `sourceName`. The param list is lowercased
  // when it is read above, so the comparison key is `sourcename`; `source` and `merchant`
  // stay as compatibility reads for drafts produced before that field name settled.
  const sourceUncertain = uncertainFields.has('sourcename')
    || uncertainFields.has('source')
    || uncertainFields.has('merchant');
  const categoryUncertain = uncertainFields.has('category');
  const dateUncertain = uncertainFields.has('date');

  // Validation speaks only after the user has tried to save, in the same pattern the
  // expense form uses. Nothing is red on a freshly opened form.
  const amountNeedsAttention = hasAttemptedSave && !amountValid;
  const categoryNeedsAttention = hasAttemptedSave && !categoryValid;

  // Supported currencies come from the real conversion-rate map, never a local
  // hardcoded list. The active entry currency is always present even before the
  // provider resolves.
  const currencyOptions = useMemo(() => {
    const codes = Object.keys(conversionRates);
    return codes.includes(selectedCurrency) ? codes : [selectedCurrency, ...codes];
  }, [conversionRates, selectedCurrency]);

  const tint = selectedCategory
    ? (CategoryTints[selectedCategory.id as keyof typeof CategoryTints] ?? CategoryTints.other)
    : CategoryTints.other;
  const tintColors = ts.isDark ? tint.dark : tint.light;

  // Plain, constant, positive. It states the amount and currency it will save and never
  // becomes a checklist of what is missing.
  const saveLabel = amountValid
    ? `Save Income (${formatCurrency(parsedAmount, selectedCurrency)})`
    : 'Save Income';

  const activateAmount = useCallback(() => {
    Keyboard.dismiss();
    noteInputRef.current?.blur();
    setAmountActive(true);
  }, []);

  const deactivateAmount = useCallback(() => {
    setAmountActive(false);
  }, []);

  const loadSourceHistory = useCallback(() => databaseService.getDistinctIncomeSources(), []);

  const handleKeyPress = useCallback((key: string) => {
    setAmount(prev => {
      let current = prev;
      // Pair decimal handling (code.html lines 860-872): the initial 0.00 or 0 is
      // cleared on the first key, decimals cap at two places, integer caps at 7.
      if (current === '0.00' || current === '0') current = '';
      if (key === 'delete') {
        current = current.slice(0, -1);
        if (current.length === 0) current = '0';
      } else if (key === '.') {
        if (!current.includes('.')) current = (current === '' ? '0' : current) + '.';
      } else if (current.includes('.')) {
        const parts = current.split('.');
        if (parts[1].length < 2) current += key;
      } else if (current.length < MAX_INT_DIGITS) {
        current += key;
      }
      return current;
    });
  }, []);

  // Phase 21 M5. A picked date is clamped to now before it reaches state.
  const handleDateSelection = useCallback((event: unknown, next: Date) => {
    const clamped = clampTransactionDate(next.getTime());
    handleDateChange(event, new Date(clamped ?? Date.now()));
  }, [handleDateChange]);

  const doSave = useCallback(async (allowDuplicate = false) => {
    setHasAttemptedSave(true);
    if (!selectedCategory || parsedAmount <= 0) return;
    const safeDate = isFutureTransactionDate(enteredDate.getTime())
      ? (clampTransactionDate(enteredDate.getTime()) ?? Date.now())
      : enteredDate.getTime();
    setSaveFailed(false);
    setSaving(allowDuplicate ? 'saving' : 'checking');
    const candidate = {
      source: 'manual' as const,
      origin: 'manual_income' as const,
      sourceName: source.trim(),
      amount: parsedAmount,
      currency: selectedCurrency,
      category: selectedCategory.id,
      date: safeDate,
      note: note.trim() || undefined,
      isRecurring,
      recurrenceInterval: isRecurring ? recurrenceInterval : undefined,
      recurrenceDays: isRecurring && recurrenceInterval === 'custom' ? formatRecurrenceDays(recurrenceDays) : undefined,
    };
    try {
      const repository = await databaseService.getCaptureRepository();
      // The typed S-15 recurring handoff runs inside this shared resolver's
      // transaction, so no parallel recurring subsystem exists here.
      const resolution = await resolveIncomeSave(repository, candidate, allowDuplicate ? 'save_anyway' : 'confirm');
      if (resolution.status === 'duplicate') {
        setDuplicateWarning(resolution.duplicate);
        setSaving('idle');
        return;
      }
      if (resolution.status !== 'saved') {
        setSaving('idle');
        return;
      }
      await runCaptureSideEffects(resolution, candidate, {
        onExpenseSaved: async () => undefined,
        // FR-11.3: income uses the income hook only, so it can never run the
        // expense-only spend badge path.
        onIncomeSaved: checkForNewAchievements,
        scheduleNotification: (savedCandidate) => {
          if ('sourceName' in savedCandidate) {
            notificationService.scheduleIncomeNotification(incomeDisplayName(savedCandidate.sourceName), formatCurrency(savedCandidate.amount, savedCandidate.currency));
          }
        },
      });
      setSaving('idle');
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      // Plain success copy that still states exactly what was saved.
      showToast(`Income saved: ${formatCurrency(parsedAmount, selectedCurrency)}`, 'success');
      router.back();
    } catch {
      logger.error('Failed to save income', 'save_failed');
      setSaving('idle');
      setSaveFailed(true);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    }
  }, [source, parsedAmount, selectedCurrency, selectedCategory, note, enteredDate, isRecurring, recurrenceInterval, recurrenceDays, checkForNewAchievements, showToast, router]);

  // Phase 21 M4 (Issue 6). The button is always tappable unless a save is already in
  // flight. Validation speaks on press.
  const handleSave = useCallback(() => {
    if (busy) return;
    setHasAttemptedSave(true);
    if (!amountValid || !categoryValid || customDaysInvalid) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      const target = !amountValid
        ? amountAnchorY.current
        : !categoryValid
          ? categoryAnchorY.current
          : recurringAnchorY.current;
      scrollRef.current?.scrollTo({ y: Math.max(0, target - Spacing.s4), animated: true });
      return;
    }
    void doSave(false);
  }, [amountValid, busy, categoryValid, customDaysInvalid, doSave]);

  const handleCancel = useCallback(() => {
    void Haptics.selectionAsync();
    router.back();
  }, [router]);

  const selectCurrency = useCallback((code: string) => {
    currencyTouched.current = true;
    setSelectedCurrency(code);
    setCurrencySheetOpen(false);
  }, []);

  const openCategory = useCallback(() => {
    void Haptics.selectionAsync();
    deactivateAmount();
    setCategoryPickerVisible(true);
  }, [deactivateAmount]);

  return (
    <SafeAreaView edges={['top']} style={[styles.screen, { backgroundColor: ts.bg.screen }]}>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={styles.header}>
          <ScalePressable
            haptic={false}
            accessibilityRole="button"
            accessibilityLabel="Cancel and return"
            onPress={handleCancel}
            style={[styles.headerBack, { backgroundColor: ts.bg.surface, borderColor: ts.border.card }]}
          >
            <ChevronLeft color={ts.icon.default} size={20} />
          </ScalePressable>

          <View style={styles.headerCenter}>
            <Text accessibilityRole="header" style={[Typography.headlineMd, { color: ts.text.onSurface }]} numberOfLines={1}>
              Add Income
            </Text>
          </View>

          <Pressable
            onPress={() => { void Haptics.selectionAsync(); deactivateAmount(); setCurrencySheetOpen(true); }}
            accessibilityRole="button"
            accessibilityLabel={`Entry currency ${selectedCurrency}. Change currency`}
            style={[styles.currencyChip, { backgroundColor: ts.raw.purple100, borderColor: ts.border.primary20 }]}
          >
            <Text numberOfLines={1} adjustsFontSizeToFit style={[Typography.micro, { fontFamily: 'Manrope_700Bold', color: ts.text.primary }]}>
              {`${selectedCurrency} ${symbol}`}
            </Text>
            <ChevronDown size={12} color={ts.text.primary} />
          </Pressable>
        </View>

        <ScrollView
          ref={scrollRef}
          style={styles.flex}
          contentContainerStyle={styles.body}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <Animated.View style={[enterStyle, styles.stack]}>
            {saveFailed ? (
              <View
                accessibilityRole="alert"
                style={[styles.errorBox, { backgroundColor: ts.bg.error10, borderColor: ts.border.error20 }]}
              >
                <Text style={[Typography.labelMd, { color: ts.text.error }]}>
                  Could not save. Nothing was lost. Check the fields and try again.
                </Text>
              </View>
            ) : null}

            {voiceTranscript ? (
              <View style={[styles.card, { backgroundColor: ts.bg.surface, borderColor: ts.border.primary20 }]}>
                <Pressable
                  onPress={() => { void Haptics.selectionAsync(); setTranscriptExpanded(value => !value); }}
                  accessibilityRole="button"
                  accessibilityLabel={isTranscriptExpanded ? 'Hide what you said' : 'Show what you said'}
                  accessibilityState={{ expanded: isTranscriptExpanded }}
                  style={styles.transcriptHeader}
                >
                  <View style={[styles.toggleIcon, { backgroundColor: ts.raw.purple100 }]}>
                    <Mic size={14} color={ts.text.primary} />
                  </View>
                  <View style={styles.flex}>
                    <Text style={[Typography.labelBold, { color: ts.text.onSurface }]}>Spoken note</Text>
                    <Text numberOfLines={1} style={[Typography.micro, { color: ts.text.onSurfaceVariant }]}>
                      {uncertainFields.size > 0 ? 'Some fields were guessed. Check them before saving.' : 'Check the draft before saving.'}
                    </Text>
                  </View>
                  {isTranscriptExpanded ? <ChevronUp size={18} color={ts.icon.muted} /> : <ChevronDown size={18} color={ts.icon.muted} />}
                </Pressable>
                {isTranscriptExpanded ? (
                  <Text style={[Typography.bodyRegular, styles.transcriptBody, { color: ts.text.onSurfaceVariant }]}>
                    {voiceTranscript}
                  </Text>
                ) : null}
              </View>
            ) : null}

            <View onLayout={event => { amountAnchorY.current = event.nativeEvent.layout.y; }}>
              <Pressable
                onPress={activateAmount}
                accessibilityRole="button"
                accessibilityLabel={`Income amount ${amount} ${selectedCurrency}. Tap to type with the keypad`}
                accessibilityState={{ selected: isAmountActive }}
                style={[
                  styles.card,
                  styles.heroCard,
                  {
                    backgroundColor: ts.bg.surface,
                    borderColor: amountNeedsAttention
                      ? ts.border.error20
                      : amountUncertain
                        ? ts.raw.warningBorder
                        : ts.raw.successBorder,
                  },
                ]}
              >
                <View style={styles.rowBetween}>
                  <Text style={[Typography.labelMd, { color: ts.text.onSurfaceVariant }]}>Income Amount</Text>
                  {amountNeedsAttention ? (
                    <Text style={[Typography.micro, { color: ts.text.error }]}>Add the amount you received</Text>
                  ) : amountUncertain ? (
                    <Text style={[Typography.micro, { color: ts.raw.warningContainerText }]}>Check this amount</Text>
                  ) : (
                    <View style={[styles.inflowTag, { backgroundColor: ts.raw.successContainer, borderColor: ts.raw.successBorder }]}>
                      <Text style={[Typography.micro, { fontFamily: 'Manrope_700Bold', color: ts.raw.successText }]}>+ Cash Inflow</Text>
                    </View>
                  )}
                </View>
                <View style={styles.amountRow}>
                  <Text style={[Typography.headlineSm, { color: ts.isDark ? ts.raw.primaryBorder : ts.text.onSurface }]}>{symbol}</Text>
                  <Text numberOfLines={1} adjustsFontSizeToFit style={[Typography.displayLg, styles.amountValue, { color: ts.text.onSurface }]}>
                    {amount}
                  </Text>
                  {isAmountActive ? <Animated.View style={[styles.cursor, { backgroundColor: ts.text.primary }, cursorStyle]} /> : null}
                </View>
              </Pressable>
            </View>

            <View style={styles.fieldBlock}>
              <View style={styles.fieldLabelRow}>
                <Text style={[Typography.labelMd, { color: ts.text.onSurfaceVariant }]}>Income Source</Text>
                <Text style={[Typography.micro, { color: sourceUncertain ? ts.raw.warningContainerText : ts.text.onSurfaceVariant }]}>
                  {sourceUncertain ? 'Check this name' : 'Optional'}
                </Text>
              </View>
              <MerchantHistoryInput
                value={source}
                onChangeText={setSource}
                loadHistory={loadSourceHistory}
                placeholder="e.g. Employer, Client, Investment, Gift"
                accessibilityLabel="Income source, optional"
                onFocus={deactivateAmount}
                leadingIcon={(
                  <View style={[styles.inputIcon, { backgroundColor: ts.raw.purple100 }]}>
                    <Briefcase size={14} color={ts.text.primary} />
                  </View>
                )}
              />
            </View>

            <View onLayout={event => { categoryAnchorY.current = event.nativeEvent.layout.y; }} style={styles.fieldBlock}>
              <View style={styles.fieldLabelRow}>
                <Text style={[Typography.labelMd, { color: ts.text.onSurfaceVariant }]}>Category</Text>
                {categoryNeedsAttention ? (
                  <Text style={[Typography.micro, { color: ts.text.error }]}>Pick a category</Text>
                ) : categoryUncertain ? (
                  <Text style={[Typography.micro, { color: ts.raw.warningContainerText }]}>Check this category</Text>
                ) : null}
              </View>
              <ScalePressable
                haptic={false}
                accessibilityRole="button"
                accessibilityLabel={selectedCategory ? `Category, ${selectedCategory.title}. Change category` : 'Select category'}
                onPress={openCategory}
                style={[styles.categoryChip, { backgroundColor: ts.bg.surface, borderColor: categoryNeedsAttention ? ts.border.error20 : categoryUncertain ? ts.raw.warningBorder : ts.border.card }]}
              >
                <View style={[styles.categoryIcon, { backgroundColor: tintColors[0] }]}>
                  <CategoryGlyph iconName={selectedCategory?.icon_name} size={20} color={tintColors[1]} />
                </View>
                <View style={styles.flex}>
                  <Text numberOfLines={1} style={[Typography.bodyBold, { color: selectedCategory ? ts.text.onSurface : ts.text.onSurfaceVariant }]}>
                    {selectedCategory?.title ?? 'Select category'}
                  </Text>
                </View>
                <View style={styles.changeRow}>
                  <Text style={[Typography.labelMd, { color: ts.text.primary }]}>Change</Text>
                  <ChevronRight size={16} color={ts.text.primary} />
                </View>
              </ScalePressable>
              {categoryLoadFailed ? (
                <View style={[styles.errorBox, { backgroundColor: ts.bg.error10, borderColor: ts.border.error20, marginTop: Spacing.s3 }]}>
                  <Text style={[Typography.labelMd, { color: ts.text.error }]}>
                    Categories could not be loaded.
                  </Text>
                  <ScalePressable haptic={false} accessibilityRole="button" accessibilityLabel="Retry loading categories" onPress={() => { void loadCategories(); }} style={styles.retry}>
                    <Text style={[Typography.labelMd, { color: ts.text.primary }]}>Retry</Text>
                  </ScalePressable>
                </View>
              ) : null}
            </View>

            <ScalePressable
              haptic={false}
              accessibilityRole="button"
              accessibilityLabel={`Date and time: ${dateLabel}. Tap to change`}
              onPress={() => { void Haptics.selectionAsync(); deactivateAmount(); openDateTimeField(); }}
              style={[styles.card, styles.dateCard, { backgroundColor: ts.bg.surface, borderColor: dateUncertain ? ts.raw.warningBorder : ts.border.card }]}
            >
              <View style={styles.dateLeft}>
                <View style={[styles.dateIcon, { backgroundColor: ts.raw.purple100 }]}>
                  <Calendar size={16} color={ts.text.primary} />
                </View>
                <View style={styles.flex}>
                  <Text style={[Typography.labelMd, { color: ts.text.onSurface }]}>Date & Time</Text>
                  <Text numberOfLines={1} style={[Typography.micro, { color: dateUncertain ? ts.raw.warningContainerText : ts.text.onSurfaceVariant }]}>
                    {dateUncertain ? `${dateLabel} · check this` : dateLabel}
                  </Text>
                </View>
              </View>
              <View style={styles.changeRow}>
                <Text style={[Typography.labelMd, { color: ts.text.primary }]}>Change</Text>
                <ChevronRight size={16} color={ts.text.primary} />
              </View>
            </ScalePressable>

            <View style={styles.fieldBlock}>
              <View style={styles.fieldLabelRow}>
                <Text style={[Typography.labelMd, { color: ts.text.onSurfaceVariant }]}>Note</Text>
                <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant }]}>Optional</Text>
              </View>
              <View style={[styles.inputRow, { backgroundColor: ts.bg.surface, borderColor: ts.border.card }]}>
                <TextInput
                  ref={noteInputRef}
                  value={note}
                  onChangeText={setNote}
                  onFocus={deactivateAmount}
                  placeholder="Add deposit notes or invoice #..."
                  placeholderTextColor={ts.text.onSurfaceVariant}
                  selectionColor={ts.raw.primary}
                  accessibilityLabel="Note, optional"
                  style={[styles.input, Typography.bodyRegular, { color: ts.text.onSurface }]}
                />
              </View>
            </View>

            <View onLayout={event => { recurringAnchorY.current = event.nativeEvent.layout.y; }}>
              <RecurringScheduleSection
                enabled={isRecurring}
                onToggle={next => { deactivateAmount(); setRecurring(next); }}
                interval={recurrenceInterval}
                onIntervalChange={next => { deactivateAmount(); setRecurrenceInterval(next); }}
                recurrenceDays={recurrenceDays}
                onRecurrenceDaysChange={next => { deactivateAmount(); setRecurrenceDays(next); }}
                anchorDate={enteredDate.getTime()}
                title="Recurring Income"
                idleSubtitle="Same schedule the recurring screen uses"
                showDayError={hasAttemptedSave}
              />
            </View>

          </Animated.View>
        </ScrollView>

        {isAmountActive ? <DockedNumpad onKeyPress={handleKeyPress} onDone={deactivateAmount} /> : null}

        <View style={[styles.footer, { backgroundColor: ts.bg.screen, borderTopColor: ts.border.subtle }]}>
          <View style={[styles.footerContent, { paddingBottom: Math.max(Spacing.s4, insets.bottom) }]}>
            <View style={styles.actionRow}>
              <View style={styles.cancelSlot}>
                <PeachButton
                  title="Cancel"
                  variant="quiet"
                  size="lg"
                  fullWidth
                  onPress={handleCancel}
                  disabled={busy}
                />
              </View>
              <View style={styles.saveSlot}>
                <PeachButton
                  title={saveLabel}
                  variant="primary"
                  size="xl"
                  fullWidth
                  onPress={handleSave}
                  disabled={busy}
                  isLoading={busy}
                  adjustsLabelFontSize
                />
              </View>
            </View>
          </View>
        </View>

        {dateTimePlatform === 'android' && dateTimeField.visible ? (
          <DateTimePicker
            value={enteredDate}
            mode={dateTimeField.mode}
            is24Hour={false}
            maximumDate={new Date()}
            onValueChange={handleDateSelection}
            onDismiss={dismissDateTimeField}
          />
        ) : null}
      </KeyboardAvoidingView>

      <CategoryPickerSheet
        visible={isCategoryPickerVisible}
        categories={categories}
        selectedId={selectedCategory?.id}
        flowType="income"
        originLabel={source.trim() || undefined}
        originAmount={parsedAmount > 0 ? formatCurrency(parsedAmount, selectedCurrency) : undefined}
        onSelect={(category) => { setSelectedCategory(category); setCategoryPickerVisible(false); }}
        onCategoryCreated={(category) => {
          setCategories(current => (current.some(item => item.id === category.id) ? current : [...current, category]));
          setSelectedCategory(category);
        }}
        onClose={() => setCategoryPickerVisible(false)}
      />

      {/* One currency control on this screen: the header chip opens this sheet. */}
      <Modal visible={isCurrencySheetOpen} transparent animationType="slide" onRequestClose={() => setCurrencySheetOpen(false)}>
        <View style={[styles.sheetScrim, { backgroundColor: ts.bg.overlay }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setCurrencySheetOpen(false)} accessibilityLabel="Dismiss currency picker" />
          <View
            accessibilityViewIsModal
            style={[styles.sheet, { backgroundColor: ts.raw.surface, borderColor: ts.border.card, paddingBottom: Math.max(Spacing.s4, insets.bottom) }]}
          >
            <View style={[styles.sheetHandle, { backgroundColor: ts.raw.outline }]} />
            <View style={styles.sheetHeader}>
              <View style={styles.flex}>
                <Text accessibilityRole="header" style={[Typography.headlineMd, { color: ts.text.onSurface }]}>Entry currency</Text>
                <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant, marginTop: 2 }]}>
                  This decides the currency this deposit is saved in.
                </Text>
              </View>
              <Pressable onPress={() => setCurrencySheetOpen(false)} accessibilityRole="button" accessibilityLabel="Close currency picker" hitSlop={8} style={styles.sheetClose}>
                <Text style={[Typography.labelMd, { color: ts.text.onSurfaceVariant }]}>Close</Text>
              </Pressable>
            </View>
            <EntryCurrencyPicker value={selectedCurrency} options={currencyOptions} onSelect={selectCurrency} maxVisible={8} />
          </View>
        </View>
      </Modal>

      <DateTimeFieldSheet
        visible={dateTimePlatform === 'ios' && dateTimeField.visible}
        value={enteredDate}
        mode={dateTimeField.mode}
        maximumDate={new Date()}
        onValueChange={handleDateSelection}
        onDismiss={dismissDateTimeField}
        onSwitchMode={selectDateTimeMode}
        onDone={doneDateTimeField}
      />

      {duplicateWarning ? (
        <DuplicateWarningModal
          visible
          duplicate={duplicateWarning}
          incoming={{
            merchant: source.trim(),
            amount: parsedAmount,
            currency: selectedCurrency,
            category: selectedCategory?.id ?? '',
            type: 'income',
            date: enteredDate.getTime(),
          }}
          onSaveAnyway={() => { setDuplicateWarning(null); void doSave(true); }}
          onDiscard={() => { setDuplicateWarning(null); showToast('Duplicate discarded', 'info'); }}
        />
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  screen: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.s5,
    paddingTop: Spacing.s3,
    paddingBottom: Spacing.s2,
    gap: Spacing.s3,
  },
  headerBack: {
    width: 44,
    height: 44,
    borderRadius: Radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  headerCenter: { flex: 1, minWidth: 0, alignItems: 'center' },
  currencyChip: {
    flexDirection: 'row',
    gap: Spacing.s1,
    minWidth: 44,
    minHeight: 44,
    paddingHorizontal: Spacing.s3,
    borderRadius: Radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  // The body no longer reserves space for a floating action bar: the dock and the
  // action bar are layout siblings under the scroll view.
  body: { paddingHorizontal: Spacing.s5, paddingTop: Spacing.s2, paddingBottom: Spacing.s6, gap: Spacing.s3 },
  stack: { gap: Spacing.s3 },
  card: { borderWidth: 1, borderRadius: Radii.lg, padding: Spacing.s4, gap: Spacing.s2 },
  heroCard: { borderRadius: Radii.xl, borderWidth: 2, padding: Spacing.s5 },
  // Pair renders the source, category and note labels above a single surface
  // box, so each field is a label row plus its own bordered surface.
  fieldBlock: { gap: Spacing.s1 },
  fieldLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.s2,
    paddingHorizontal: Spacing.s1,
  },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: Spacing.s2 },
  inflowTag: {
    paddingHorizontal: Spacing.s2,
    paddingVertical: 1,
    borderRadius: Radii.full,
    borderWidth: 1,
    flexShrink: 0,
  },
  amountRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', paddingVertical: Spacing.s2 },
  amountValue: { fontVariant: ['tabular-nums'], marginLeft: Spacing.s1 },
  cursor: { width: 2, height: CURSOR_HEIGHT, borderRadius: 1, marginLeft: 2 },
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
  inputIcon: { width: 28, height: 28, borderRadius: Radii.sm, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  input: { flex: 1, minWidth: 0, paddingVertical: Spacing.s2 },
  categoryChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.s3,
    borderRadius: Radii.lg,
    borderWidth: 1,
    padding: Spacing.s3,
    minHeight: 64,
  },
  categoryIcon: { width: 40, height: 40, borderRadius: Radii.md, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  changeRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s1, flexShrink: 0 },
  dateCard: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  dateLeft: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3, flex: 1, minWidth: 0 },
  dateIcon: { width: 32, height: 32, borderRadius: Radii.sm, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  toggleIcon: { width: 28, height: 28, borderRadius: Radii.sm, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  transcriptHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3, minHeight: 44 },
  transcriptBody: { marginTop: Spacing.s1 },
  errorBox: { borderWidth: 1, borderRadius: Radii.md, padding: Spacing.s3, gap: Spacing.s2 },
  retry: { minHeight: 44, justifyContent: 'center' },
  footer: { borderTopWidth: 1 },
  footerContent: { paddingHorizontal: Spacing.s4, paddingTop: Spacing.s3 },
  actionRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3 },
  cancelSlot: { width: '32%' },
  saveSlot: { flex: 1 },
  sheetScrim: { flex: 1, justifyContent: 'flex-end' },
  sheet: {
    width: '100%',
    borderTopLeftRadius: Radii.xxl,
    borderTopRightRadius: Radii.xxl,
    borderTopWidth: 1,
    paddingTop: Spacing.s3,
    paddingHorizontal: Spacing.s5,
    gap: Spacing.s3,
  },
  sheetHandle: { width: 40, height: 6, borderRadius: Radii.full, alignSelf: 'center' },
  sheetHeader: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: Spacing.s3 },
  sheetClose: { minHeight: 44, justifyContent: 'center' },
});
