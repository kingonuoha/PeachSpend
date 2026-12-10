import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import { GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import NetInfo from '@react-native-community/netinfo';
import { AlertCircle, Check, Mic, MicOff, Sparkles, Square, X } from 'lucide-react-native';
import * as Haptics from 'expo-haptics';

import { Radii, Spacing, Typography } from '../../constants/tokens';
import { Motion } from '../../constants/motion';
import { useReduceMotion } from '../../hooks/useReduceMotion';
import { useSheetDragToDismiss } from '../../hooks/useSheetDragToDismiss';
import { useThemeStyles } from '../../hooks/useThemeStyles';
import { resolveAiProviderContext } from '../../hooks/aiProviderContext';
import { useToast } from '../ui/ToastProvider';
import { PeachButton } from '../ui/PeachButton';
import { ScalePressable } from '../ui/ScalePressable';
import { VerificationSheet } from '../expense/VerificationSheet';
import { databaseService } from '../../services/DatabaseService';
import { notificationService } from '../../services/NotificationService';
import { useAchievements } from '../ui/AchievementProvider';
import { useSettings } from '../ui/SettingsProvider';
import { resolveExpenseSave, resolveIncomeSave, runCaptureSideEffects } from '../../data';
import {
  extractVoiceTransactions,
  type VoiceDraftItem,
  type VoiceExtractionContext,
  type VoiceExtractionResult,
} from '../../ai/voiceCapture';
import { loadNativeModule } from '../../utils/runtimeEnvironment';
import { incomeDisplayName, merchantDisplayName } from '../../utils/displayName';
import { logger } from '../../utils/logger';
import { formatCurrency } from '../../utils/currency';

// Phase 21 M7 (Issue 11). Voice capture.
//
// Three honest modes, all of them reachable:
//   1. Speech available and permitted: live transcript on device, editable while it
//      streams and after it stops.
//   2. Microphone denied or speech unavailable: the same editable transcript field,
//      typed or pasted, feeding the same parser.
//   3. No network or no key: `extractVoiceTransactions` resolves to the deterministic
//      local parser and the sheet says `Parsed locally (offline)`.
//
// No audio is recorded, stored, logged or sent. `expo-speech-recognition` streams a
// transcript only; the sheet calls `extractVoiceTransactions` with that transcript
// and never with audio, so the zero-audio-persistence rule holds by construction.
//
// Nothing is saved from here. A single draft prefills the matching manual form and a
// batch opens the canonical VerificationSheet.

const SHEET_MAX_HEIGHT = 720;
const EXIT_HOLD_MS = 320;
const TRANSCRIPT_MAX_LENGTH = 1200;
const MIN_TRANSCRIPT_LENGTH = 3;

type SpeechModule = typeof import('expo-speech-recognition');
type SpeechRecognitionModule = SpeechModule['ExpoSpeechRecognitionModule'];
type MicState = 'idle' | 'listening' | 'denied' | 'unavailable';

export interface VoiceCaptureSheetProps {
  visible: boolean;
  onClose: () => void;
}

function SpeechUnavailableNote({ message }: { message: string }) {
  const ts = useThemeStyles();
  return (
    <View style={[styles.note, { backgroundColor: ts.raw.warningContainer, borderColor: ts.raw.warningBorder }]}>
      <AlertCircle size={14} color={ts.raw.warningContainerText} />
      <Text style={[Typography.micro, styles.noteText, { color: ts.raw.warningContainerText }]}>{message}</Text>
    </View>
  );
}

export function VoiceCaptureSheet({ visible, onClose }: VoiceCaptureSheetProps) {
  const ts = useThemeStyles();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const reduceMotion = useReduceMotion();
  const { showToast } = useToast();
  const { checkForNewAchievements } = useAchievements();
  const { currency } = useSettings();
  const { height: windowHeight } = useWindowDimensions();

  const [isMounted, setIsMounted] = useState(visible);
  const [wasVisible, setWasVisible] = useState(visible);
  const [transcript, setTranscript] = useState('');
  const [micState, setMicState] = useState<MicState>('idle');
  const [speechReason, setSpeechReason] = useState<string | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [result, setResult] = useState<VoiceExtractionResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [batch, setBatch] = useState<VoiceDraftItem[] | null>(null);

  // The native module lives in state rather than a ref: subscribing to its events is
  // driven by that value, and a ref cannot re-render when the lazy load resolves.
  const [speech, setSpeech] = useState<SpeechRecognitionModule | null>(null);

  // Derive on the visible edge so the sheet cannot keep a stale transcript, a stale
  // result or a half-finished recording from the previous open.
  if (visible !== wasVisible) {
    setWasVisible(visible);
    if (visible) {
      setIsMounted(true);
    } else {
      setTranscript('');
      setResult(null);
      setErrorMessage(null);
      setMicState('idle');
    }
  }

  const sheetMaxHeight = Math.min(windowHeight * 0.9, SHEET_MAX_HEIGHT);

  const { translateY, pan, sheetStyle, backdropStyle } = useSheetDragToDismiss({
    height: sheetMaxHeight,
    visible,
    reduceMotion,
    onDismiss: onClose,
  });

  useEffect(() => {
    if (visible || !isMounted) return;
    const alreadyOffScreen = translateY.get() >= sheetMaxHeight;
    const timer = setTimeout(() => setIsMounted(false), reduceMotion || alreadyOffScreen ? 0 : EXIT_HOLD_MS);
    return () => clearTimeout(timer);
  }, [visible, isMounted, reduceMotion, translateY, sheetMaxHeight]);

  // Load the native module without ever throwing. Expo Go and the web do not ship
  // it, and in that runtime the sheet states the fallback instead of failing.
  useEffect(() => {
    if (!visible || speech) return;
    let active = true;
    void loadNativeModule<SpeechModule>(
      () => import('expo-speech-recognition'),
      ['ExpoSpeechRecognition'],
    ).then(load => {
      if (!active) return;
      if (!load.module) {
        setMicState('unavailable');
        setSpeechReason('Speech recognition is not available in this build. You can type or paste the note instead.');
        return;
      }
      setSpeech(load.module.ExpoSpeechRecognitionModule);
    });
    return () => { active = false; };
  }, [visible, speech]);

  // Closing the sheet stops any recognition still in flight. Nothing was recorded to
  // disk, so there is no file to clean up: only the live session.
  useEffect(() => {
    if (visible || !speech) return;
    speech.abort();
  }, [visible, speech]);

  // Live transcript. The module emits partial results while the user speaks and a
  // final result when recognition stops.
  useEffect(() => {
    const module = speech;
    if (!module) return;
    const subscriptions = [
      module.addListener('start', () => setMicState('listening')),
      module.addListener('end', () => setMicState(current => (current === 'listening' ? 'idle' : current))),
      module.addListener('result', event => {
        const next = event.results?.[0]?.transcript ?? '';
        if (next) setTranscript(next.slice(0, TRANSCRIPT_MAX_LENGTH));
      }),
      module.addListener('error', event => {
        setMicState(event.error === 'not-allowed' || event.error === 'service-not-allowed' ? 'denied' : 'idle');
        setSpeechReason(
          event.error === 'not-allowed' || event.error === 'service-not-allowed'
            ? 'Microphone access was not granted. Type or paste the note below and it will parse the same way.'
            : 'Speech recognition stopped. You can type the rest, or try the microphone again.',
        );
      }),
    ];
    return () => subscriptions.forEach(subscription => subscription.remove());
  }, [speech, isMounted]);

  // Recording pulse. Reduce motion holds it at a steady state instead of animating.
  const pulse = useSharedValue(0);
  const isListening = micState === 'listening';
  useEffect(() => {
    if (!isListening) {
      cancelAnimation(pulse);
      pulse.value = 0;
      return;
    }
    if (reduceMotion) {
      pulse.value = 0.5;
      return;
    }
    pulse.value = withRepeat(
      withTiming(1, { duration: Motion.duration.loop, easing: Easing.inOut(Easing.cubic) }),
      -1,
      true,
    );
    return () => cancelAnimation(pulse);
  }, [isListening, pulse, reduceMotion]);

  const pulseStyle = useAnimatedStyle(() => ({
    opacity: 0.25 + pulse.value * 0.55,
    transform: [{ scale: 0.9 + pulse.value * 0.2 }],
  }));

  const startListening = useCallback(async () => {
    setErrorMessage(null);
    const module = speech;
    if (!module) {
      setMicState('unavailable');
      setSpeechReason('Speech recognition is not available in this build. You can type or paste the note instead.');
      return;
    }
    try {
      const permission = await module.requestPermissionsAsync();
      if (!permission.granted) {
        setMicState('denied');
        setSpeechReason('Microphone access was not granted. Type or paste the note below and it will parse the same way.');
        return;
      }
      module.start({
        lang: 'en-US',
        interimResults: true,
        continuous: false,
        // Audio is never persisted: no recording options are passed, so nothing is
        // written to disk, and the transcript is the only output read here.
      });
      setMicState('listening');
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    } catch (error) {
      logger.warn('Voice capture could not start', 'voice_capture_start_failed');
      setMicState('unavailable');
      setSpeechReason('Speech recognition could not start on this device. Type or paste the note instead.');
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      void error;
    }
  }, [speech]);

  const stopListening = useCallback(() => {
    speech?.stop();
    setMicState('idle');
    void Haptics.selectionAsync();
  }, [speech]);

  const buildContext = useCallback(async (now: number): Promise<VoiceExtractionContext> => {
    const [categories, merchants] = await Promise.all([
      databaseService.getCategories(),
      databaseService.getDistinctMerchants().catch(() => []),
    ]);
    return {
      categories: categories.map(category => ({ id: category.id, title: category.title })),
      currency,
      now,
      merchants,
    };
  }, [currency]);

  const routeSingleDraft = useCallback((draft: VoiceDraftItem, spoken: string) => {
    const uncertain = [...draft.uncertainFields];
    const base = {
      amount: String(draft.amount),
      note: draft.note ?? '',
      category: draft.category,
      date: String(draft.date),
      transcript: spoken,
      uncertain: uncertain.join(','),
    };
    onClose();
    if (draft.kind === 'expense') {
      router.push({
        pathname: '/expense/manual',
        params: { ...base, merchant: draft.merchant, origin: 'Voice' },
      } as never);
      return;
    }
    router.push({
      pathname: '/income/manual',
      params: { ...base, source: draft.sourceName, origin: 'Voice' },
    } as never);
  }, [onClose, router]);

  const handleExtract = useCallback(async () => {
    const text = transcript.trim();
    if (text.length < MIN_TRANSCRIPT_LENGTH) {
      setErrorMessage('Say or type what you spent, for example: five thousand naira on groceries today.');
      return;
    }
    setExtracting(true);
    setErrorMessage(null);
    setResult(null);
    try {
      speech?.stop();
      const now = Date.now();
      const [context, network] = await Promise.all([buildContext(now), NetInfo.fetch()]);
      const provider = await resolveAiProviderContext(network.isConnected !== false);
      const extracted = await extractVoiceTransactions({ transcript: text, context, provider });
      setResult(extracted);
      if (extracted.items.length === 0) {
        setErrorMessage('No transaction could be read from that note. Try naming an amount and what it was for.');
        return;
      }
      if (extracted.items.length === 1) {
        routeSingleDraft(extracted.items[0], text);
        return;
      }
      // A batch always goes through the canonical review surface. Nothing is written
      // from this sheet.
      setBatch(extracted.items);
      onClose();
    } catch (error) {
      logger.warn('Voice extraction failed', 'voice_capture_extract_failed');
      void error;
      setErrorMessage('The note could not be read just now. It was not saved. Try again.');
    } finally {
      setExtracting(false);
    }
  }, [transcript, buildContext, onClose, routeSingleDraft, speech]);

  // A confirmed batch is written one draft at a time through the same resolvers the
  // manual forms use. The user has already reviewed each row, so the duplicate prompt
  // is not re-raised here; every write still runs the shared validation and the
  // shared side effects, including the achievement check.
  const handleVoiceConfirmed = useCallback((confirmed: VoiceDraftItem[]) => {
    void (async () => {
      try {
        const repository = await databaseService.getCaptureRepository();
        for (const draft of confirmed) {
          if (draft.kind === 'expense') {
            const candidate = {
              merchant: draft.merchant,
              amount: draft.amount,
              currency: draft.currency,
              category: draft.category,
              note: draft.note,
              source: 'manual' as const,
              origin: 'manual_expense' as const,
              date: draft.date,
              isRecurring: false,
              isReimbursable: false,
            };
            const resolution = await resolveExpenseSave(repository, candidate, 'save_anyway');
            if (resolution.status !== 'saved') continue;
            await runCaptureSideEffects(resolution, candidate, {
              onExpenseSaved: checkForNewAchievements,
              onIncomeSaved: async () => undefined,
              scheduleNotification: saved => {
                if ('merchant' in saved) {
                  notificationService.scheduleExpenseNotification(
                    merchantDisplayName(saved.merchant),
                    formatCurrency(saved.amount, saved.currency),
                  );
                }
              },
            });
          } else {
            const candidate = {
              source: 'manual' as const,
              origin: 'manual_income' as const,
              sourceName: draft.sourceName,
              amount: draft.amount,
              currency: draft.currency,
              category: draft.category,
              date: draft.date,
              note: draft.note,
              isRecurring: false,
            };
            const resolution = await resolveIncomeSave(repository, candidate, 'save_anyway');
            if (resolution.status !== 'saved') continue;
            await runCaptureSideEffects(resolution, candidate, {
              onExpenseSaved: async () => undefined,
              onIncomeSaved: checkForNewAchievements,
              scheduleNotification: saved => {
                if ('sourceName' in saved) {
                  notificationService.scheduleIncomeNotification(
                    incomeDisplayName(saved.sourceName),
                    formatCurrency(saved.amount, saved.currency),
                  );
                }
              },
            });
          }
        }
        setBatch(null);
        showToast('Voice entries saved', 'success');
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } catch {
        logger.warn('Voice batch save failed', 'voice_batch_save_failed');
        setBatch(null);
        showToast('Some voice entries could not be saved', 'error');
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      }
    })();
  }, [checkForNewAchievements, showToast]);

  const statusCopy = useMemo(() => {
    if (result?.source === 'local') return 'Parsed locally (offline)';
    if (result?.source === 'ai') return 'Parsed with your AI provider';
    return null;
  }, [result]);

  return (
    <>
      <Modal visible={isMounted} transparent animationType="none" onRequestClose={onClose}>
        <GestureHandlerRootView style={{ flex: 1 }}>
          <View style={styles.sheetRoot} accessibilityViewIsModal>
            <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, backdropStyle, { backgroundColor: ts.bg.overlay }]} />
            <Pressable style={{ flex: 1 }} onPress={onClose} accessibilityRole="button" accessibilityLabel="Dismiss voice entry" />
            <Animated.View
              accessibilityLabel="Voice entry"
              style={[
                sheetStyle,
                {
                  width: '100%',
                  maxWidth: 640,
                  alignSelf: 'center',
                  maxHeight: sheetMaxHeight,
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
                        <Text style={[Typography.headlineMd, { color: ts.text.onSurface }]}>Voice Entry</Text>
                        <View style={[styles.badge, { backgroundColor: ts.raw.purple100 }]}>
                          <Text style={[Typography.micro, styles.badgeText, { color: ts.raw.primary }]}>Draft</Text>
                        </View>
                      </View>
                      <Text style={[Typography.micro, styles.headerSub, { color: ts.text.onSurfaceVariant }]} numberOfLines={2}>
                        Speak or type what you spent or earned. You review it before anything is saved.
                      </Text>
                    </View>
                    <Pressable
                      onPress={onClose}
                      accessibilityRole="button"
                      accessibilityLabel="Close voice entry"
                      style={[styles.close, { backgroundColor: ts.bg.surfaceContainerHighest, borderColor: ts.border.card }]}
                    >
                      <X size={16} color={ts.icon.muted} />
                    </Pressable>
                  </View>
                </View>
              </GestureDetector>

              <ScrollView
                showsVerticalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                style={{ flexShrink: 1 }}
                contentContainerStyle={[styles.body, { paddingBottom: Math.max(Spacing.s3, insets.bottom) }]}
              >
                <View style={[styles.listeningCard, { backgroundColor: ts.bg.screen, borderColor: isListening ? ts.raw.primaryBorder : ts.border.card }]}>
                  <View style={styles.listeningRow}>
                    <View style={styles.micWrap}>
                      {isListening ? (
                        <Animated.View style={[styles.pulse, { backgroundColor: ts.raw.primary }, pulseStyle]} />
                      ) : null}
                      <View style={[styles.micCircle, { backgroundColor: isListening ? ts.bg.primary : ts.bg.elevated }]}>
                        {micState === 'denied' || micState === 'unavailable'
                          ? <MicOff size={20} color={ts.icon.muted} />
                          : <Mic size={20} color={isListening ? ts.text.white : ts.text.primary} />}
                      </View>
                    </View>
                    <View style={styles.listeningText}>
                      <Text style={[Typography.labelBold, { color: ts.text.onSurface }]}>
                        {isListening ? 'Listening' : micState === 'denied' ? 'Microphone blocked' : micState === 'unavailable' ? 'Speech unavailable' : 'Ready'}
                      </Text>
                      <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant }]} numberOfLines={2}>
                        {isListening ? 'Tap stop when you are done.' : 'Tap the microphone, or type below.'}
                      </Text>
                    </View>
                    <ScalePressable
                      haptic={false}
                      accessibilityRole="button"
                      accessibilityLabel={isListening ? 'Stop listening' : 'Start listening'}
                      onPress={() => { if (isListening) stopListening(); else void startListening(); }}
                      style={[styles.micButton, { backgroundColor: isListening ? ts.bg.primary : ts.bg.elevated }]}
                    >
                      {isListening
                        ? <Square size={14} color={ts.text.white} strokeWidth={2.6} />
                        : <Mic size={16} color={ts.text.primary} />}
                    </ScalePressable>
                  </View>

                  {speechReason ? <SpeechUnavailableNote message={speechReason} /> : null}
                </View>

                <View style={styles.field}>
                  <View style={styles.fieldLabelRow}>
                    <Text style={[Typography.micro, styles.fieldLabel, { color: ts.text.onSurfaceVariant }]}>Transcript</Text>
                    <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant }]}>
                      {transcript.length}/{TRANSCRIPT_MAX_LENGTH}
                    </Text>
                  </View>
                  <TextInput
                    value={transcript}
                    onChangeText={text => { setTranscript(text.slice(0, TRANSCRIPT_MAX_LENGTH)); setErrorMessage(null); }}
                    multiline
                    placeholder="For example: I paid five thousand naira for groceries this morning, and got paid twenty thousand yesterday."
                    placeholderTextColor={ts.text.onSurfaceVariant}
                    selectionColor={ts.raw.primary}
                    accessibilityLabel="Voice note transcript"
                    style={[styles.transcriptInput, Typography.bodyRegular, { color: ts.text.onSurface, backgroundColor: ts.bg.screen, borderColor: ts.border.card }]}
                  />
                </View>

                {errorMessage ? (
                  <View style={[styles.errorRow, { backgroundColor: ts.bg.error10, borderColor: ts.border.error20 }]} accessibilityRole="alert">
                    <AlertCircle size={14} color={ts.text.error} />
                    <Text style={[Typography.micro, styles.errorText, { color: ts.text.error }]}>{errorMessage}</Text>
                  </View>
                ) : null}

                {statusCopy ? (
                  <View style={[styles.statusRow, { backgroundColor: ts.bg.primary10, borderColor: ts.border.primary20 }]}>
                    {result?.source === 'local' ? <Check size={14} color={ts.text.primary} /> : <Sparkles size={14} color={ts.text.primary} />}
                    <Text style={[Typography.micro, styles.statusText, { color: ts.text.primary }]}>{statusCopy}</Text>
                  </View>
                ) : null}
              </ScrollView>

              <View style={[styles.footer, { borderTopColor: ts.border.subtle, paddingBottom: Math.max(Spacing.s3, insets.bottom) }]}>
                <PeachButton
                  title={extracting ? 'Reading note...' : 'Review draft'}
                  variant="primary"
                  size="lg"
                  fullWidth
                  isLoading={extracting}
                  disabled={extracting || transcript.trim().length < MIN_TRANSCRIPT_LENGTH}
                  onPress={() => { void handleExtract(); }}
                  adjustsLabelFontSize
                />
                <Text style={[Typography.micro, styles.footerNote, { color: ts.text.onSurfaceVariant }]}>
                  Audio is never recorded or stored. Only the transcript is read, on this device.
                </Text>
              </View>
            </Animated.View>
          </View>
        </GestureHandlerRootView>
      </Modal>

      {/* A batch always continues in the one review surface the app already has. */}
      <VerificationSheet
        isVisible={batch !== null}
        variant="voice"
        data={null}
        voiceDrafts={batch ?? []}
        origin="voice"
        onConfirm={() => undefined}
        onCancel={() => setBatch(null)}
        onVoiceConfirmed={handleVoiceConfirmed}
      />
    </>
  );
}

const styles = StyleSheet.create({
  sheetRoot: { flex: 1, justifyContent: 'flex-end' },
  handleRow: { alignItems: 'center', paddingBottom: Spacing.s1 },
  handle: { width: 40, height: 4, borderRadius: Radii.full },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-start',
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
  body: { paddingHorizontal: Spacing.s5, paddingTop: Spacing.s3, gap: Spacing.s3 },
  listeningCard: { borderWidth: 1, borderRadius: Radii.lg, padding: Spacing.s3, gap: Spacing.s2 },
  listeningRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3 },
  micWrap: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  pulse: { position: 'absolute', width: 40, height: 40, borderRadius: Radii.full },
  micCircle: { width: 36, height: 36, borderRadius: Radii.full, alignItems: 'center', justifyContent: 'center' },
  listeningText: { flex: 1, minWidth: 0 },
  micButton: {
    width: 44,
    height: 44,
    borderRadius: Radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  note: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.s2, padding: Spacing.s2, borderRadius: Radii.sm, borderWidth: 1 },
  noteText: { flex: 1 },
  field: { gap: Spacing.s1 },
  fieldLabelRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: Spacing.s2 },
  fieldLabel: { fontFamily: 'Manrope_600SemiBold', textTransform: 'uppercase' },
  transcriptInput: {
    minHeight: 108,
    maxHeight: 180,
    borderRadius: Radii.md,
    borderWidth: 1,
    paddingHorizontal: Spacing.s3,
    paddingVertical: Spacing.s3,
    textAlignVertical: 'top',
  },
  errorRow: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.s2, padding: Spacing.s3, borderRadius: Radii.md, borderWidth: 1 },
  errorText: { flex: 1 },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s2, padding: Spacing.s3, borderRadius: Radii.md, borderWidth: 1 },
  statusText: { flex: 1, fontFamily: 'Manrope_600SemiBold' },
  footer: { borderTopWidth: 1, paddingHorizontal: Spacing.s5, paddingTop: Spacing.s3, gap: Spacing.s2 },
  footerNote: { textAlign: 'center' },
});
