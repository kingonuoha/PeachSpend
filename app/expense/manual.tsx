import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Keyboard,
  KeyboardAvoidingView,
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
import { Image } from 'expo-image';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Briefcase, Calendar, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Mic, Tag } from 'lucide-react-native';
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
import { ToggleSwitch } from '../../components/ui/ToggleSwitch';
import { DockedNumpad } from '../../components/capture/DockedNumpad';
import { DateTimeFieldSheet } from '../../components/capture/DateTimeFieldSheet';
import { useDateTimeFieldControl } from '../../components/capture/useDateTimeFieldControl';
import { CategoryGlyph } from '../../components/capture/CategoryGlyph';
import { CategoryPickerSheet, type CaptureCategory } from '../../components/capture/CategoryPickerSheet';
import { RecurringScheduleSection } from '../../components/capture/RecurringScheduleSection';
import { MerchantHistoryInput } from '../../components/capture/MerchantHistoryInput';
import { DuplicateWarningModal } from '../../components/expense/DuplicateWarningModal';
import { databaseService } from '../../services/DatabaseService';
import { notificationService } from '../../services/NotificationService';
import { logger } from '../../utils/logger';
import { useAchievements } from '../../components/ui/AchievementProvider';
import { formatAmountInput, formatCurrency } from '../../utils/currency';
import { clampTransactionDate, isFutureTransactionDate } from '../../utils/transactionDate';
import { merchantDisplayName } from '../../utils/displayName';
import { formatRecurrenceDays, type RecurrenceInterval } from '../../data/RecurringContracts';
import { resolveExpenseSave, runCaptureSideEffects, type DuplicateMatch } from '../../data';

const MAX_INT_DIGITS = 7;
const CURSOR_HEIGHT = 32;

// How long the merchant field has to settle before the persisted category
// suggestion for it is read, so typing a name does not issue a read per keystroke.
const MERCHANT_SUGGESTION_DELAY_MS = 400;

export default function ManualEntryScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{
    origin?: string;
    imageUri?: string;
    amount?: string;
    merchant?: string;
    note?: string;
    category?: string;
    date?: string;
    transcript?: string;
    uncertain?: string;
  }>();
  const ts = useThemeStyles();
  const insets = useSafeAreaInsets();
  const reduceMotion = useReduceMotion();
  const { currency, getCurrencySymbol } = useSettings();
  const { showToast } = useToast();
  const { checkForNewAchievements } = useAchievements();

  // Phase 21 M7. A voice draft arrives as prefill params and is always reviewed here
  // before it can be saved. Nothing is written from the sheet.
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
  const [merchant, setMerchant] = useState(() => (typeof params.merchant === 'string' ? params.merchant : ''));
  const [note, setNote] = useState(() => (typeof params.note === 'string' ? params.note : ''));
  const [selectedCategory, setSelectedCategory] = useState<CaptureCategory | null>(null);
  const [categories, setCategories] = useState<CaptureCategory[]>([]);
  const [categoryLoadFailed, setCategoryLoadFailed] = useState(false);
  const [isCategoryPickerVisible, setCategoryPickerVisible] = useState(false);
  const [isReimbursable, setReimbursable] = useState(false);
  const [isRecurring, setRecurring] = useState(false);
  const [recurrenceInterval, setRecurrenceInterval] = useState<RecurrenceInterval>('monthly');
  const [recurrenceDays, setRecurrenceDays] = useState<number[]>([]);
  const [duplicateWarning, setDuplicateWarning] = useState<DuplicateMatch | null>(null);
  const [saving, setSaving] = useState<'idle' | 'checking' | 'saving'>('idle');
  const [saveFailed, setSaveFailed] = useState(false);
  const [hasAttemptedSave, setHasAttemptedSave] = useState(false);
  // DEC-11-01. The amount card opens with the docked numpad in place and the native
  // keyboard dismissed; focusing any other control hands the bottom back.
  const [isAmountActive, setAmountActive] = useState(true);
  const [isReceiptExpanded, setReceiptExpanded] = useState(false);
  const [isTranscriptExpanded, setTranscriptExpanded] = useState(false);
  // The date and time control is one shared implementation with the income form.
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
  // Y offsets of the fields that can carry an error, measured once per layout so the
  // scroll-to-error lands on the first invalid one instead of the top of the form.
  const amountAnchorY = useRef(0);
  const categoryAnchorY = useRef(0);
  const recurringAnchorY = useRef(0);
  // Set once the user picks a category themselves, so a late merchant suggestion can
  // never overwrite a choice they made.
  const categoryChosenByUser = useRef(false);

  const receiptImageUri = typeof params.imageUri === 'string' && params.imageUri.trim() ? params.imageUri.trim() : null;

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
      if (categoryChosenByUser.current || items.length === 0) return;
      // A voice draft names its own category and a manual entry starts empty, so the
      // only automatic default is the user's most recent real expense.
      const preselected = typeof params.category === 'string'
        ? items.find(category => category.id === params.category) ?? null
        : null;
      if (preselected) {
        categoryChosenByUser.current = true;
        setSelectedCategory(preselected);
        return;
      }
      if (voiceTranscript) return;
      try {
        const recent = await databaseService.getRecentExpenses(1);
        const recentCategoryId = recent[0]?.category ?? null;
        const remembered = recentCategoryId ? items.find(category => category.id === recentCategoryId) ?? null : null;
        if (remembered) setSelectedCategory(remembered);
      } catch {
        // A failed recent read just leaves the field empty.
      }
    } catch {
      setCategoryLoadFailed(true);
    }
  }, [params.category, voiceTranscript]);

  // A typed merchant can suggest the category the user settled on for that merchant
  // last time. The read is deferred so typing does not issue one per keystroke, and it
  // never overrides a category the user picked in this form.
  useEffect(() => {
    const trimmed = merchant.trim();
    if (!trimmed || categoryChosenByUser.current) return;
    let active = true;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const repository = await databaseService.getCaptureRepository();
          const remembered = await repository.getRememberedCategory(trimmed);
          if (!active || categoryChosenByUser.current || !remembered) return;
          const match = categories.find(category => category.id === remembered) ?? null;
          if (!match) return;
          setSelectedCategory(match);
        } catch {
          // A memory read failure leaves whatever default is already shown.
        }
      })();
    }, MERCHANT_SUGGESTION_DELAY_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [categories, merchant]);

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

  const symbol = getCurrencySymbol(currency);
  const dateLabel = `${isToday(enteredDate) ? 'Today' : format(enteredDate, 'EEE, MMM d')} · ${format(enteredDate, 'h:mm a')}`;
  const amountNeedsAttention = hasAttemptedSave && !amountValid;
  const categoryNeedsAttention = hasAttemptedSave && !categoryValid;
  const amountUncertain = uncertainFields.has('amount');
  const merchantUncertain = uncertainFields.has('merchant');
  const categoryUncertain = uncertainFields.has('category');
  const dateUncertain = uncertainFields.has('date');

  const tint = selectedCategory
    ? (CategoryTints[selectedCategory.id as keyof typeof CategoryTints] ?? CategoryTints.other)
    : CategoryTints.other;
  const tintColors = ts.isDark ? tint.dark : tint.light;
  // Pair reimbursable chip is blue-100 on blue-600 in light and blue-900/40 on
  // blue-400 in dark, so it follows the theme like every other tint.
  const reimburseTint = ts.isDark ? CategoryTints.transport.dark : CategoryTints.transport.light;

  // The primary action never changes job. It states what it will save, or just what it
  // does, and every missing field is explained next to that field instead.
  const saveLabel = amountValid
    ? `Save Expense (${formatCurrency(parsedAmount, currency)})`
    : 'Save Expense';

  // DEC-11-01. Activating the amount card owns the bottom of the screen: the native
  // keyboard is dismissed and the docked numpad takes its place.
  const activateAmount = useCallback(() => {
    Keyboard.dismiss();
    noteInputRef.current?.blur();
    setAmountActive(true);
  }, []);

  // Any other control taking focus or opening a sheet removes the numpad from the
  // layout before the native keyboard or the sheet appears, so the two can never
  // compete for the same space. Phase 21 M4 ties every non-amount control to this.
  const deactivateAmount = useCallback(() => {
    setAmountActive(false);
  }, []);

  const loadMerchantHistory = useCallback(() => databaseService.getDistinctMerchants(), []);

  const handleSelectCategory = useCallback((category: CaptureCategory) => {
    categoryChosenByUser.current = true;
    setSelectedCategory(category);
    setCategoryPickerVisible(false);
  }, []);

  const handleCategoryCreated = useCallback((category: CaptureCategory) => {
    categoryChosenByUser.current = true;
    setCategories(current => (current.some(item => item.id === category.id) ? current : [...current, category]));
    setSelectedCategory(category);
  }, []);

  const handleKeyPress = useCallback((key: string) => {
    setAmount(prev => {
      let current = prev;
      // Pair JS (code.html lines 900-932): the initial 0.00 or 0 is cleared on
      // the first key, decimals cap at two places, and the integer caps at 7.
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

  // Phase 21 M5. A picked date is clamped to now before it reaches state, so a future
  // value can never be carried into the save candidate.
  const handleDateSelection = useCallback((event: unknown, next: Date) => {
    const clamped = clampTransactionDate(next.getTime());
    handleDateChange(event, new Date(clamped ?? Date.now()));
  }, [handleDateChange]);

  const doSave = useCallback(async (allowDuplicate = false) => {
    setHasAttemptedSave(true);
    if (!selectedCategory || parsedAmount <= 0) return;
    // The transaction date is clamped again at the boundary: the picker guards the
    // input, and this guards the saved value regardless of how it was set.
    const safeDate = isFutureTransactionDate(enteredDate.getTime())
      ? (clampTransactionDate(enteredDate.getTime()) ?? Date.now())
      : enteredDate.getTime();
    setSaveFailed(false);
    setSaving(allowDuplicate ? 'saving' : 'checking');
    const candidate = {
      merchant: merchant.trim(),
      amount: parsedAmount,
      currency,
      category: selectedCategory.id,
      note: note.trim() || undefined,
      source: 'manual' as const,
      origin: 'manual_expense' as const,
      date: safeDate,
      isRecurring,
      recurrenceInterval: isRecurring ? recurrenceInterval : undefined,
      recurrenceDays: isRecurring && recurrenceInterval === 'custom' ? formatRecurrenceDays(recurrenceDays) : undefined,
      isReimbursable,
    };
    try {
      const repository = await databaseService.getCaptureRepository();
      const resolution = await resolveExpenseSave(repository, candidate, allowDuplicate ? 'save_anyway' : 'confirm');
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
        onExpenseSaved: checkForNewAchievements,
        onIncomeSaved: async () => undefined,
        scheduleNotification: (savedCandidate) => {
          if ('merchant' in savedCandidate) {
            notificationService.scheduleExpenseNotification(merchantDisplayName(savedCandidate.merchant), formatCurrency(savedCandidate.amount, savedCandidate.currency));
          }
        },
      });
      setSaving('idle');
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast('Expense saved', 'success');
      router.back();
    } catch {
      logger.error('Failed to save manual expense', 'save_failed');
      setSaving('idle');
      setSaveFailed(true);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    }
  }, [merchant, parsedAmount, currency, selectedCategory, note, enteredDate, isRecurring, recurrenceInterval, recurrenceDays, isReimbursable, checkForNewAchievements, showToast, router]);

  // Phase 21 M4 (Issue 6). The button is always tappable unless a save is already in
  // flight. Validation speaks on press: inline messages, an error haptic, and a
  // scroll to the first field that needs the user.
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
              Log Expense
            </Text>
          </View>

          <View
            accessibilityLabel={`Currency ${currency}`}
            style={[styles.currencyChip, { backgroundColor: ts.raw.purple100 }]}
          >
            <Text numberOfLines={1} adjustsFontSizeToFit style={[Typography.micro, { fontFamily: 'Manrope_700Bold', color: ts.text.primary }]}>
              {`${currency} ${symbol}`}
            </Text>
          </View>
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
                  <View style={[styles.dateIcon, { backgroundColor: ts.raw.purple100 }]}>
                    <Mic size={16} color={ts.text.primary} />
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

            {receiptImageUri ? (
              <View style={[styles.card, { backgroundColor: ts.bg.surface, borderColor: ts.border.card }]}>
                <Pressable
                  onPress={() => { void Haptics.selectionAsync(); setReceiptExpanded(value => !value); }}
                  accessibilityRole="button"
                  accessibilityLabel={isReceiptExpanded ? 'Hide the captured receipt' : 'Show the captured receipt'}
                  accessibilityState={{ expanded: isReceiptExpanded }}
                  style={styles.receiptHeader}
                >
                  <View style={[styles.dateIcon, { backgroundColor: ts.raw.purple100 }]}>
                    <Tag size={16} color={ts.text.primary} />
                  </View>
                  <View style={styles.flex}>
                    <Text style={[Typography.labelBold, { color: ts.text.onSurface }]}>Captured receipt</Text>
                    <Text numberOfLines={1} style={[Typography.micro, { color: ts.text.onSurfaceVariant }]}>
                      {isReceiptExpanded ? 'Tap to hide' : 'Tap to read it while you type'}
                    </Text>
                  </View>
                  {isReceiptExpanded ? <ChevronUp size={18} color={ts.icon.muted} /> : <ChevronDown size={18} color={ts.icon.muted} />}
                </Pressable>
                {isReceiptExpanded ? (
                  <View style={styles.receiptImageWrap}>
                    <Image
                      source={{ uri: receiptImageUri }}
                      style={styles.receiptImage}
                      contentFit="contain"
                      accessibilityLabel="Captured receipt photo"
                    />
                  </View>
                ) : null}
              </View>
            ) : null}

            <View onLayout={event => { amountAnchorY.current = event.nativeEvent.layout.y; }}>
              <Pressable
                onPress={activateAmount}
                accessibilityRole="button"
                accessibilityLabel={`Amount spent ${formatAmountInput(amount) || '0.00'} ${currency}. Tap to type with the keypad`}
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
                        : isAmountActive
                          ? ts.border.primary20
                          : ts.border.card,
                  },
                ]}
              >
                <View style={styles.rowBetween}>
                  <Text style={[Typography.labelMd, { color: ts.text.onSurfaceVariant }]}>Amount Spent</Text>
                  {amountNeedsAttention ? (
                    <Text style={[Typography.micro, { color: ts.text.error }]}>Add the amount you spent</Text>
                  ) : amountUncertain ? (
                    <Text style={[Typography.micro, { color: ts.raw.warningContainerText }]}>Check this amount</Text>
                  ) : null}
                </View>
                <View style={styles.amountRow}>
                  <Text style={[Typography.headlineSm, { color: ts.text.primary }]}>{symbol}</Text>
                  <Text numberOfLines={1} adjustsFontSizeToFit style={[Typography.displayLg, styles.amountValue, { color: ts.text.onSurface }]}>
                    {formatAmountInput(amount) || '0.00'}
                  </Text>
                  {isAmountActive ? <Animated.View style={[styles.cursor, { backgroundColor: ts.text.primary }, cursorStyle]} /> : null}
                </View>
              </Pressable>
            </View>

            <View style={styles.formGroup}>
              <View style={[styles.card, { backgroundColor: ts.bg.surface, borderColor: merchantUncertain ? ts.raw.warningBorder : ts.border.card }]}>
                <View style={styles.rowBetween}>
                  <Text style={[Typography.labelMd, { color: ts.text.onSurface }]}>Merchant</Text>
                  <Text style={[Typography.micro, { color: merchantUncertain ? ts.raw.warningContainerText : ts.text.onSurfaceVariant }]}>
                    {merchantUncertain ? 'Check this name' : 'Optional'}
                  </Text>
                </View>
                <MerchantHistoryInput
                  value={merchant}
                  onChangeText={setMerchant}
                  loadHistory={loadMerchantHistory}
                  placeholder="e.g. Whole Foods, Blue Bottle Coffee"
                  accessibilityLabel="Merchant, optional"
                  onFocus={deactivateAmount}
                  leadingIcon={<Tag size={16} color={ts.icon.muted} />}
                />
              </View>

              <View onLayout={event => { categoryAnchorY.current = event.nativeEvent.layout.y; }} style={[styles.card, { backgroundColor: ts.bg.surface, borderColor: categoryNeedsAttention ? ts.border.error20 : categoryUncertain ? ts.raw.warningBorder : ts.border.card }]}>
                <View style={styles.rowBetween}>
                  <Text style={[Typography.labelMd, { color: ts.text.onSurface }]}>Category</Text>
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
                  onPress={() => { void Haptics.selectionAsync(); deactivateAmount(); setCategoryPickerVisible(true); }}
                  style={[styles.categoryChip, { backgroundColor: ts.bg.screen, borderColor: categoryNeedsAttention ? ts.border.error20 : ts.border.card }]}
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
                onPress={() => {
                  void Haptics.selectionAsync();
                  deactivateAmount();
                  openDateTimeField();
                }}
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

              <View style={[styles.card, { backgroundColor: ts.bg.surface, borderColor: ts.border.card }]}>
                <View style={styles.rowBetween}>
                  <Text style={[Typography.labelMd, { color: ts.text.onSurface }]}>Note</Text>
                  <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant }]}>Optional</Text>
                </View>
                <View style={[styles.inputRow, { backgroundColor: ts.bg.screen }]}>
                  <TextInput
                    ref={noteInputRef}
                    value={note}
                    onChangeText={setNote}
                    onFocus={deactivateAmount}
                    placeholder="Add receipt notes or memo..."
                    placeholderTextColor={ts.text.onSurfaceVariant}
                    selectionColor={ts.raw.primary}
                    accessibilityLabel="Note, optional"
                    style={[styles.input, Typography.bodyRegular, { color: ts.text.onSurface }]}
                  />
                </View>
              </View>

              <View style={[styles.card, styles.togglesCard, { backgroundColor: ts.bg.surface, borderColor: ts.border.card }]}>
                <View style={styles.toggleRow}>
                  <View style={styles.toggleLeft}>
                    <View style={[styles.toggleIcon, { backgroundColor: reimburseTint[0] }]}>
                      <Briefcase size={14} color={reimburseTint[1]} />
                    </View>
                    <View style={styles.flex}>
                      <Text style={[Typography.labelBold, { color: ts.text.onSurface }]}>Reimbursable</Text>
                      <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant }]}>Tag as business expense</Text>
                    </View>
                  </View>
                  <ToggleSwitch
                    value={isReimbursable}
                    onToggle={() => { deactivateAmount(); setReimbursable(value => !value); }}
                    activeColor={reimburseTint[1]}
                    label="Reimbursable expense"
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
                  title="Repeats"
                  idleSubtitle="Create recurring schedule"
                  showDayError={hasAttemptedSave}
                />
              </View>
            </View>
          </Animated.View>
        </ScrollView>

        {/* DEC-11-01. The bottom dock is part of the layout, not an overlay: the numpad
            and the action bar take their own space, so neither can cover a field at any
            scroll position. When a text field has focus the numpad is removed from the
            tree entirely and the native keyboard owns this space. */}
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
            display="default"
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
        flowType="expense"
        originLabel={merchant.trim() || undefined}
        originAmount={parsedAmount > 0 ? formatCurrency(parsedAmount, currency) : undefined}
        onSelect={handleSelectCategory}
        onCategoryCreated={handleCategoryCreated}
        onClose={() => setCategoryPickerVisible(false)}
      />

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
            merchant: merchant.trim(),
            amount: parsedAmount,
            currency,
            category: selectedCategory?.id ?? '',
            type: 'expense',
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
    paddingTop: Spacing.s1,
    paddingBottom: Spacing.s3,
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
    minWidth: 44,
    minHeight: 44,
    paddingHorizontal: Spacing.s2,
    borderRadius: Radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  body: { paddingHorizontal: Spacing.s5, paddingBottom: Spacing.s6, gap: Spacing.s4 },
  stack: { gap: Spacing.s4 },
  card: { borderWidth: 1, borderRadius: Radii.lg, padding: Spacing.s4, gap: Spacing.s2 },
  heroCard: { borderRadius: Radii.lg },
  // Pair groups the field cards with `space-y-3` (12) inside the wider
  // `space-y-4` body stack.
  formGroup: { gap: Spacing.s3 },
  // Pair toggles card uses `space-y-3` between the rows and the divider.
  togglesCard: { gap: Spacing.s3 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: Spacing.s2 },
  amountRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', paddingVertical: Spacing.s1 },
  amountValue: { fontVariant: ['tabular-nums'], marginLeft: Spacing.s1 },
  cursor: { width: 2, height: CURSOR_HEIGHT, borderRadius: 1, marginLeft: 2 },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.s2,
    borderRadius: Radii.sm,
    borderWidth: 1,
    borderColor: 'transparent',
    paddingHorizontal: Spacing.s3,
    minHeight: 44,
  },
  input: { flex: 1, minWidth: 0, paddingVertical: Spacing.s2 },
  categoryChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.s3,
    borderRadius: Radii.md,
    borderWidth: 1,
    padding: Spacing.s3,
    minHeight: 64,
  },
  categoryIcon: { width: 40, height: 40, borderRadius: Radii.sm, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  changeRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s1, flexShrink: 0 },
  dateCard: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  dateLeft: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3, flex: 1, minWidth: 0 },
  dateIcon: { width: 32, height: 32, borderRadius: Radii.full, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  toggleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: Spacing.s3 },
  toggleLeft: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3, flex: 1, minWidth: 0 },
  toggleIcon: { width: 28, height: 28, borderRadius: 8, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  receiptHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3, minHeight: 44 },
  receiptImageWrap: { borderRadius: Radii.sm, overflow: 'hidden', backgroundColor: '#000000' },
  receiptImage: { width: '100%', aspectRatio: 3 / 4, maxHeight: 320 },
  transcriptHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3, minHeight: 44 },
  transcriptBody: { marginTop: Spacing.s1 },
  errorBox: { borderWidth: 1, borderRadius: Radii.md, padding: Spacing.s3, gap: Spacing.s2 },
  retry: { minHeight: 44, justifyContent: 'center' },
  footer: { borderTopWidth: 1 },
  footerContent: { paddingHorizontal: Spacing.s4, paddingTop: Spacing.s3 },
  actionRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3 },
  cancelSlot: { width: '32%' },
  saveSlot: { flex: 1 },
});
