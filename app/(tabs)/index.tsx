import React, { useCallback, useMemo, useState } from 'react';
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import {
  ArrowDown,
  Bell,
  ChevronRight,
  Eye,
  EyeOff,
  Flame,
  Leaf,
  RotateCcw,
  Sparkles,
  User,
  Zap,
} from 'lucide-react-native';

import { CategoryTints, Colors, Gradients, Radii, Spacing, Typography } from '../../constants/tokens';
import { useThemeStyles } from '../../hooks/useThemeStyles';
import { useBottomClearance } from '../../components/navigation/useBottomClearance';
import { useTokenReload } from '../../hooks/useDataFreshness';
import { useSettings } from '../../components/ui/SettingsProvider';
import { useToast } from '../../components/ui/ToastProvider';
import { PeachButton } from '../../components/ui/PeachButton';
import { ScalePressable } from '../../components/ui/ScalePressable';
import { Skeleton } from '../../components/ui/Skeleton';
import StreakSplash, { selectNextStreakBadge } from '../../components/ui/StreakSplash';
import { BadgeDetailModal } from '../../components/ui/BadgeDetailModal';
import { CategoryGlyph } from '../../components/capture/CategoryGlyph';
import { homeDataService } from '../../data/homeDataRepository';
import { parseStoredBudget } from '../../data/SettingsContracts';
import { databaseService } from '../../services/DatabaseService';
import { profileDataService } from '../../services/DataServices';
import { formatCurrency } from '../../utils/currency';
import { formatRelativeDateWithTime } from '../../utils/dateFormat';
import { merchantDisplayName } from '../../utils/displayName';
import type { Expense } from '../../types/database';
import type { HomeSnapshot } from '../../data/HomeContracts';
import type { AchievementState } from '../../data/ProfileContracts';

const MASK = '••••••';
const MAX_CATEGORIES = 4;
const RECENT_LIMIT = 5;

// BUG-09-11b. Home reads expenses, income, the unread notification count and the
// settings that decide its currency and visibility, so a write to any of those is
// a real invalidation of its snapshot. Nothing else asks it to re-read.
const HOME_FRESHNESS_DOMAINS = ['ledger', 'settings', 'notifications'] as const;

interface CategoryInfo {
  title: string;
  icon_name: string;
}

interface HomeLoad {
  snapshot: HomeSnapshot;
  categories: Record<string, CategoryInfo>;
}

const GRADIENT_START = { x: 0.33, y: 0 };
const GRADIENT_END = { x: 0.67, y: 1 };
const GRADIENT_LOCATIONS: [number, number, number] = [0, 0.45, 1];

// Canonical S-02 avatar ring, code.html line 159: bg-gradient-to-tr from-amber-300
// to-rose-400 with purple-950 initials. Sourced from the locked pair, not a new palette.
const AVATAR_GRADIENT = ['#FCD34D', '#FB7185'] as const;
const AVATAR_INITIAL_COLOR = '#1E0B3D';

function monthLabel(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString(undefined, { month: 'long' });
}

const DAY_MS = 86400000;

// Counts calendar days from `from` to `to` inclusive. Built on UTC fields so a
// daylight saving shift inside the range cannot turn 31 days into 30.
function calendarDayCount(from: number, to: number): number {
  const a = new Date(from);
  const b = new Date(to);
  const startOfFrom = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const startOfTo = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((startOfTo - startOfFrom) / DAY_MS) + 1;
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  return parts.slice(0, 2).map(part => part[0]).join('').toUpperCase();
}

export default function HomeScreen() {
  const router = useRouter();
  const ts = useThemeStyles();
  const insets = useSafeAreaInsets();
  const bottomClearance = useBottomClearance();
  const toast = useToast();
  const { settings, currency, convertAmount, updateSetting } = useSettings();

  const [load, setLoad] = useState<HomeLoad | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const [streakSplash, setStreakSplash] = useState<{ streak: number; badge: AchievementState | null } | null>(null);
  const [selectedBadge, setSelectedBadge] = useState<AchievementState | null>(null);

  // Income total and every other hero value come from the single typed snapshot.
  // The screen no longer issues a separate income query. The category dictionary
  // is independent of the snapshot, so both reads are issued together rather than
  // one after the other: one round trip wave instead of two.
  const fetchHome = useCallback(async (): Promise<HomeLoad> => {
    const [snapshot, list] = await Promise.all([
      homeDataService.getSnapshot(),
      databaseService.getCategories(),
    ]);
    const categories: Record<string, CategoryInfo> = {};
    for (const category of list) {
      categories[category.id] = { title: category.title, icon_name: category.icon_name };
    }
    return { snapshot, categories };
  }, []);

  const applyLoad = useCallback((next: HomeLoad) => {
    setLoad(next);
    setRefreshError(next.snapshot.state === 'offline' || next.snapshot.state === 'failure');
  }, []);

  // One read path for the screen: on first mount, and again only when local data
  // changed. It is not re-run by a focus event, a tab switch or a re-render, which
  // is what the earlier mount effect did on every navigation back to Home.
  const reload = useCallback(async () => {
    try {
      applyLoad(await fetchHome());
    } catch {
      setRefreshError(true);
    } finally {
      setLoading(false);
    }
  }, [fetchHome, applyLoad]);

  useTokenReload(HOME_FRESHNESS_DOMAINS, reload);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      applyLoad(await fetchHome());
    } catch {
      setRefreshError(true);
    } finally {
      setRefreshing(false);
    }
  }, [fetchHome, applyLoad]);

  const retry = useCallback(() => {
    setRefreshError(false);
    void onRefresh();
  }, [onRefresh]);

  const snapshot = load?.snapshot;
  const visible = settings.prices_visible !== 'false';
  const currencyCode = snapshot?.hero.currency ?? currency;
  const spend = snapshot?.hero.totalSpent ?? 0;
  const incomeTotal = snapshot?.hero.incomeTotal ?? 0;
  const netBalance = incomeTotal - spend;

  const budget = useMemo(() => {
    const limit = parseStoredBudget(settings.monthly_budget);
    if (limit <= 0) return { state: 'none' as const, progress: 0, percent: 0, cap: 0 };
    const cap = convertAmount(limit, settings.budget_currency || currency).amount;
    if (cap <= 0) return { state: 'none' as const, progress: 0, percent: 0, cap: 0 };
    const progress = spend / cap;
    const state = progress > 1 ? 'over' as const : progress >= 0.8 ? 'near' as const : 'on' as const;
    return { state, progress, percent: Math.round(progress * 100), cap };
  }, [settings.monthly_budget, settings.budget_currency, currency, convertAmount, spend]);

  // Cycle pacing, derived only from the period the snapshot reports and the real
  // remaining budget. `daysLeft` counts calendar days from the snapshot's own read
  // time through the period end, so the figure can never disagree with the totals
  // beside it and the render stays pure. With no cap the same block reports the
  // daily average instead, which is why the two numbers are labelled differently:
  // "safe to spend" is a limit, "average this month" describes what already happened.
  const pace = useMemo(() => {
    if (!snapshot) return null;
    const { start, end } = snapshot.period;
    const totalDays = calendarDayCount(start, end);
    const elapsedDays = Math.min(Math.max(calendarDayCount(start, snapshot.refreshedAt), 1), totalDays);
    const daysLeft = totalDays - elapsedDays + 1;
    const averagePerDay = spend / elapsedDays;
    const remaining = budget.cap - spend;
    return {
      daysLeft,
      averagePerDay,
      safePerDay: budget.state !== 'none' && remaining > 0 ? remaining / daysLeft : null,
      overBudget: budget.state !== 'none' && remaining < 0 ? -remaining : 0,
      // Linear projection of the current daily rate across the whole period. It is
      // labelled as a trend, never as a prediction, and it is only offered while
      // spending is at or past the near limit.
      projectedOver: budget.state === 'on' ? 0 : averagePerDay * totalDays - budget.cap,
    };
  }, [snapshot, spend, budget.cap, budget.state]);

  const insight = snapshot?.comparativeInsight;
  const month = snapshot ? monthLabel(snapshot.period.start) : '';
  const profileName = settings.profile_name?.trim() || '';
  const streakDays = snapshot?.streak.days ?? 0;
  const unread = snapshot?.unreadNotificationCount ?? 0;

  // Derived slices are memoized on the snapshot they come from: without this they
  // were rebuilt on every render, so each row received a new array identity.
  const recent = useMemo(() => snapshot?.recentTransactions ?? [], [snapshot]);
  const visibleRecent = useMemo(() => recent.slice(0, RECENT_LIMIT), [recent]);
  const categories = useMemo(() => (snapshot?.categories ?? []).slice(0, MAX_CATEGORIES), [snapshot]);

  const money = useCallback((value: number) => formatCurrency(value, currencyCode), [currencyCode]);

  // The one pacing line under the track. Hidden amounts keep their mask so the
  // line never leaks a figure the eye toggle is hiding, while the day count stays
  // readable because a day count is not an amount.
  const paceLine = useMemo(() => {
    if (!pace) return '';
    const dayLabel = `${pace.daysLeft} ${pace.daysLeft === 1 ? 'day' : 'days'} left`;
    if (budget.state === 'none') {
      return `${visible ? money(pace.averagePerDay) : MASK}/day average this month • ${dayLabel}`;
    }
    if (pace.safePerDay !== null) {
      return `${visible ? money(pace.safePerDay) : MASK}/day safe to spend • ${dayLabel}`;
    }
    return `${visible ? money(pace.overBudget) : MASK} over budget • ${dayLabel}`;
  }, [pace, budget.state, visible, money]);

  const toggleVisibility = useCallback(() => {
    const next = visible ? 'false' : 'true';
    void updateSetting('prices_visible', next);
    toast.showToast(next === 'false' ? 'Amounts hidden' : 'Amounts visible');
  }, [visible, updateSetting, toast]);

  // FR-02.6: the quiet Home streak badge opens SH-02a. The cross-link badge
  // comes from the real ProfileSnapshot achievements; a failed read falls back
  // to the live Home streak with no badge bridge rather than a fake claim.
  const openStreakSplash = useCallback(async () => {
    let streak = streakDays;
    let badge: AchievementState | null = null;
    try {
      const next = await profileDataService.getSnapshot();
      streak = next.stats.streak || streakDays;
      badge = selectNextStreakBadge(next.achievements);
    } catch {
      badge = null;
    }
    setStreakSplash({ streak, badge });
  }, [streakDays]);

  // TEMPORARY dev-only control (H6). Writes onboarding_complete through the
  // settings provider typed path, then routes to onboarding so the guard at
  // (onboarding)/index.tsx sees the fresh value. Remove before release.
  const resetOnboarding = useCallback(async () => {
    await updateSetting('onboarding_complete', 'false');
    router.push('/(onboarding)');
  }, [updateSetting, router]);

  if (loading) {
    return <HomeSkeleton />;
  }

  return (
    <View style={{ flex: 1, backgroundColor: ts.bg.screen }}>
      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingBottom: bottomClearance + Spacing.s6 }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={ts.raw.primary}
            colors={[ts.raw.primary]}
          />
        }
      >
        <LinearGradient
          colors={ts.isDark ? Gradients.dark : Gradients.light}
          locations={GRADIENT_LOCATIONS}
          start={GRADIENT_START}
          end={GRADIENT_END}
          style={[styles.hero, { paddingTop: insets.top + Spacing.s2 }]}
        >
          <View style={styles.heroHeader}>
            <ScalePressable
              accessibilityRole="button"
              accessibilityLabel="Open profile"
              hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
              onPress={() => router.push('/(tabs)/profile')}
              style={styles.identity}
            >
              <LinearGradient
                colors={AVATAR_GRADIENT}
                start={{ x: 0, y: 1 }}
                end={{ x: 1, y: 0 }}
                style={styles.avatar}
              >
                {profileName ? (
                  <Text style={styles.avatarText}>{initialsOf(profileName)}</Text>
                ) : (
                  <User size={18} color={AVATAR_INITIAL_COLOR} />
                )}
              </LinearGradient>
              <View style={styles.identityText}>
                <View style={styles.cycleRow}>
                  <Text style={styles.cycleLabel}>{month} Cycle</Text>
                  <View style={styles.cycleDot} />
                  <Text style={styles.cycleYear}>{new Date().getFullYear()}</Text>
                </View>
                <Text style={styles.profileName} numberOfLines={1}>
                  {profileName || 'PeachSpend'}
                </Text>
              </View>
            </ScalePressable>

            <View style={styles.heroActions}>
              <ScalePressable
                accessibilityRole="button"
                accessibilityLabel={visible ? 'Hide amounts' : 'Show amounts'}
                hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                onPress={toggleVisibility}
                style={styles.glassButton}
              >
                {visible ? (
                  <Eye size={16} color={Colors.white} />
                ) : (
                  <EyeOff size={16} color={Colors.white} />
                )}
              </ScalePressable>

              {streakDays > 0 ? (
                <ScalePressable
                  accessibilityRole="button"
                  accessibilityLabel={`Daily logging streak, ${streakDays} days`}
                  hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                  onPress={() => void openStreakSplash()}
                  style={[styles.glassButton, styles.streakPill]}
                >
                  <Flame size={14} color="#FCD34D" />
                  <Text style={styles.streakText}>{streakDays}d</Text>
                </ScalePressable>
              ) : (
                // Day 1 hook (audit Screen 2, "Invisible Streak Engine", line 124):
                // a zero streak used to render nothing at all, which hid the habit
                // mechanic from a brand new user. The badge is driven by the real
                // snapshot streak and opens the same SH-02a surface the active
                // streak pill opens, so it is one destination, not a second one.
                <ScalePressable
                  accessibilityRole="button"
                  accessibilityLabel="Day 1 ready, open your streak details"
                  hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                  onPress={() => void openStreakSplash()}
                  style={[styles.glassButton, styles.streakPill, styles.dayOnePill]}
                >
                  <Flame size={14} color="rgba(255,255,255,0.65)" />
                  <Text style={styles.dayOneText}>Day 1</Text>
                </ScalePressable>
              )}

              <ScalePressable
                accessibilityRole="button"
                accessibilityLabel={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
                hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                onPress={() => router.push('/notifications')}
                style={styles.glassButton}
              >
                <Bell size={16} color={Colors.white} />
                {unread > 0 ? (
                  <View style={styles.bellBadge}>
                    <Text style={styles.bellBadgeText}>{unread > 99 ? '99+' : unread}</Text>
                  </View>
                ) : null}
              </ScalePressable>
            </View>
          </View>

          {/* Tier 2, core outflow. Phase 21 M6 (Issue 9): the month is already stated
              by the cycle row above, so the eyebrow no longer repeats it, and the
              formatted amount already carries its currency symbol, so the trailing
              currency code is gone. The right half now carries the real inflow and
              the real net, so the card is balanced instead of left-heavy. */}
          <View style={styles.balanceRow}>
            <View style={styles.balancePrimary}>
              <Text style={styles.outflowLabel}>TOTAL OUTFLOW</Text>
              <Text style={styles.amount} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.55}>
                {visible ? money(spend) : MASK}
              </Text>
            </View>
            <View style={styles.balanceSecondary}>
              <View style={styles.summaryItem}>
                <View style={styles.incomeIcon}>
                  <ArrowDown size={12} color={Colors.success} />
                </View>
                <Text style={styles.summaryLabel}>Income Inflow</Text>
              </View>
              <Text style={styles.summaryValue} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>
                {visible ? money(incomeTotal) : MASK}
              </Text>
              <Text style={[styles.summaryLabel, styles.balanceNetLabel]}>Net</Text>
              <Text
                style={[
                  styles.summaryValue,
                  styles.balanceNetValue,
                  { color: netBalance >= 0 ? Colors.success : ts.raw.warning },
                ]}
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.7}
              >
                {visible ? `${netBalance >= 0 ? '+' : '-'}${money(Math.abs(netBalance))}` : MASK}
              </Text>
            </View>
          </View>

          {/* Tier 3, pacing: pill, track and the daily burn rate in one group, so
              the reader compares the limit with its own pace rather than reading a
              warning pill next to the total. */}
          <View style={styles.pacingTier}>
            {budget.state !== 'none' ? (
              <>
                <BudgetPill
                  state={budget.state}
                  percent={budget.percent}
                  projection={visible && pace !== null && pace.projectedOver > 0 ? money(pace.projectedOver) : null}
                />
                <View style={styles.budgetTrack}>
                  {budget.state === 'on' ? (
                    <LinearGradient
                      colors={[Colors.success, ts.raw.primary]}
                      start={{ x: 0, y: 0 }}
                      end={{ x: 1, y: 0 }}
                      style={[styles.budgetFill, { width: `${Math.min(budget.progress, 1) * 100}%` }]}
                    />
                  ) : (
                    <View
                      style={[
                        styles.budgetFill,
                        {
                          width: `${Math.min(budget.progress, 1) * 100}%`,
                          backgroundColor: budget.state === 'over' ? ts.raw.danger : ts.raw.warning,
                        },
                      ]}
                    />
                  )}
                </View>
              </>
            ) : null}

            {paceLine ? (
              <Text style={styles.paceLine} accessibilityLabel={paceLine}>
                {paceLine}
              </Text>
            ) : null}
          </View>

          {/* F-03R-02: the insight is derived from real period totals, so it is
              hidden with the amounts to avoid leaking direction or percent. */}
          {visible && insight?.localText ? (
            <ScalePressable
              accessibilityRole="button"
              accessibilityLabel="Open insights"
              onPress={() => router.push('/(tabs)/analytics')}
              style={[styles.insight, ts.isDark ? styles.insightDark : null]}
            >
              <View style={styles.insightLeft}>
                <Sparkles size={16} color={Colors.white} />
                <Text style={styles.insightText}>{insight.localText}</Text>
              </View>
              <ChevronRight size={16} color="rgba(255,255,255,0.7)" />
            </ScalePressable>
          ) : null}
        </LinearGradient>

        {refreshError ? (
          <View style={[styles.errorBanner, { backgroundColor: ts.raw.dangerSoft, borderColor: ts.raw.danger }]}>
            <View style={styles.errorLeft}>
              <RotateCcw size={14} color={ts.raw.danger} />
              <Text style={[styles.errorText, { color: ts.raw.danger }]}>
                {snapshot?.refresh.errorCode === 'offline'
                  ? 'Sync offline. Retaining local cache.'
                  : 'Could not load your ledger. Showing what is available.'}
              </Text>
            </View>
            <PeachButton title="Retry" variant="destructive" size="xs" onPress={retry} />
          </View>
        ) : null}

        {categories.length > 0 ? (
          <View style={styles.section}>
            <View style={styles.sectionHeader}>
              <View style={styles.sectionTitleRow}>
                <Text style={[styles.sectionTitle, { color: ts.raw.onSurface }]} numberOfLines={1}>Top Categories</Text>
                <Text style={[styles.sectionMeta, { color: ts.raw.onSurfaceVariant }]} numberOfLines={1}>{month}</Text>
              </View>
              {/* Compact by construction: the header row gives the title the flexible
                  space and this control only what its label needs, so the month and the
                  section name keep their breathing room. */}
              <View style={styles.recapAction}>
                <PeachButton
                  title="Recap"
                  variant="secondary"
                  size="xs"
                  icon={<Zap size={13} color={ts.raw.primary} />}
                  onPress={() => router.push({ pathname: '/spending-recap', params: { origin: 'home' } } as never)}
                />
              </View>
            </View>

            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ gap: Spacing.s2 }}
              accessibilityLabel="Top categories this month"
            >
              {categories.map(category => {
                const info = load?.categories[category.category];
                const tint = CategoryTints[category.category as keyof typeof CategoryTints] ?? CategoryTints.other;
                const chip = ts.isDark ? tint.dark : tint.light;
                return (
                  <ScalePressable
                    key={category.category}
                    accessibilityRole="button"
                    accessibilityLabel={`${info?.title ?? category.category}, open insights`}
                    onPress={() => router.push(`/(tabs)/analytics?category=${encodeURIComponent(category.category)}` as never)}
                    style={[
                      styles.categoryChip,
                      { backgroundColor: ts.bg.surface, borderColor: ts.raw.outline },
                    ]}
                  >
                    <View style={[styles.categoryIcon, { backgroundColor: chip[0] }]}>
                      <CategoryGlyph iconName={info?.icon_name} size={18} color={chip[1]} />
                    </View>
                    <Text style={[styles.categoryName, { color: ts.raw.onSurface }]} numberOfLines={2}>
                      {info?.title ?? category.category}
                    </Text>
                    <Text style={[styles.categoryAmount, { color: ts.raw.onSurfaceVariant }]} numberOfLines={1}>
                      {visible ? money(category.total) : MASK}
                    </Text>
                  </ScalePressable>
                );
              })}
            </ScrollView>
          </View>
        ) : null}

        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <View style={styles.sectionTitleRow}>
              <Text style={[styles.sectionTitle, { color: ts.raw.onSurface }]}>Recent Flow</Text>
              <View style={[styles.countBadge, { backgroundColor: ts.bg.elevated }]}>
                <Text style={[styles.countBadgeText, { color: ts.raw.onSurfaceVariant }]}>
                  {visibleRecent.length} {visibleRecent.length === 1 ? 'item' : 'items'}
                </Text>
              </View>
            </View>
            <ScalePressable
              accessibilityRole="button"
              accessibilityLabel="See all transactions in Insights"
              hitSlop={{ top: 12, bottom: 12, left: 8, right: 8 }}
              onPress={() => router.push('/(tabs)/analytics')}
              style={styles.seeAll}
            >
              <Text style={[styles.seeAllText, { color: ts.raw.primary }]}>See all</Text>
              <ChevronRight size={14} color={ts.raw.primary} />
            </ScalePressable>
          </View>

          {recent.length === 0 ? (
            // First Step card (audit Screen 2, "Deflating Zero-State" line 113 and
            // "Disconnected Call to Action" line 117). Replaces the dashed box whose
            // only instruction was to go and find the tab bar. Both actions below
            // are real navigations to existing routes.
            <View style={[styles.firstStep, { backgroundColor: ts.bg.surface, borderColor: ts.raw.outline }]}>
              <View style={[styles.firstStepIcon, { backgroundColor: ts.bg.primary10 }]}>
                <Leaf size={20} color={ts.raw.primary} />
              </View>
              <Text style={[styles.firstStepTitle, { color: ts.raw.onSurface }]}>Your ledger is ready</Text>
              <Text style={[styles.firstStepBody, { color: ts.raw.onSurfaceVariant }]}>
                Record your first expense to start your insights.
              </Text>
              <PeachButton
                title="Log First Expense"
                size="md"
                fullWidth
                onPress={() => router.push({ pathname: '/expense/manual', params: { origin: 'Home' } } as never)}
                style={{ marginTop: Spacing.s4 }}
              />
              <PeachButton
                title="Scan a receipt"
                variant="quiet"
                size="md"
                fullWidth
                onPress={() => router.push('/(tabs)/scan')}
                style={{ marginTop: Spacing.s2 }}
              />
            </View>
          ) : (
            <View style={styles.transactionList}>
              {visibleRecent.map(expense => (
                <TransactionRow
                  key={expense.id}
                  expense={expense}
                  info={load?.categories[expense.category]}
                  visible={visible}
                  onPress={() => router.push({
                    pathname: '/expense/[id]',
                    params: { id: expense.id, origin: 'home', ids: visibleRecent.map(item => item.id).join(',') },
                  } as never)}
                />
              ))}
            </View>
          )}
        </View>

        {__DEV__ ? (
          <View style={styles.devResetSection}>
            <View style={[styles.devResetDivider, { backgroundColor: ts.raw.outline }]} />
            <Text style={[styles.devResetNote, { color: ts.raw.onSurfaceVariant }]}>
              Temporary development control. Remove before release.
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Dev: Reset onboarding"
              onPress={resetOnboarding}
              style={({ pressed }) => [
                styles.devResetButton,
                { borderColor: ts.raw.outline },
                pressed ? styles.devResetButtonPressed : null,
              ]}
            >
              <Text style={[styles.devResetButtonText, { color: ts.raw.onSurfaceVariant }]}>
                Dev: Reset onboarding
              </Text>
            </Pressable>
          </View>
        ) : null}
      </ScrollView>

      {streakSplash ? (
        <StreakSplash
          currentStreak={streakSplash.streak}
          streakStartDate={settings.streak_start_date ?? null}
          nextBadge={streakSplash.badge}
          onDismiss={() => setStreakSplash(null)}
          onViewDetails={(badge) => setSelectedBadge(badge)}
        />
      ) : null}

      <BadgeDetailModal
        visible={selectedBadge !== null}
        badge={selectedBadge}
        currentStreak={streakSplash?.streak ?? streakDays}
        onClose={() => setSelectedBadge(null)}
      />
    </View>
  );
}

// Loading placeholder. Mirrors the loaded Home geometry: the same hero gradient and
// bottom corner radius, the same category chip and transaction row padding/radius, so
// real content arrives with no layout shift. Decorative blocks stay hidden from
// assistive tech; the container exposes a single busy label.
const HERO_PLACEHOLDER = `${Colors.white}26`; // white at 15%, the existing hero glass convention
const SKELETON_CATEGORY_COUNT = 4;
const SKELETON_RECENT_COUNT = 4;

function HomeSkeleton() {
  const ts = useThemeStyles();
  const insets = useSafeAreaInsets();
  const bottomClearance = useBottomClearance();
  const heroTint = { backgroundColor: HERO_PLACEHOLDER };

  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel="Loading your ledger"
      accessibilityState={{ busy: true }}
      style={[styles.loadingScreen, { backgroundColor: ts.bg.screen }]}
    >
      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingBottom: bottomClearance + Spacing.s6 }}
      >
        <LinearGradient
          colors={ts.isDark ? Gradients.dark : Gradients.light}
          locations={GRADIENT_LOCATIONS}
          start={GRADIENT_START}
          end={GRADIENT_END}
          style={[styles.hero, { paddingTop: insets.top + Spacing.s2 }]}
        >
          <View style={styles.heroHeader}>
            <View style={styles.identity}>
              <Skeleton width={40} height={40} borderRadius={Radii.full} style={heroTint} />
              <View style={[styles.identityText, styles.skeletonStack]}>
                <Skeleton width={96} height={11} style={heroTint} />
                <Skeleton width={120} height={16} style={heroTint} />
              </View>
            </View>
            <View style={styles.heroActions}>
              <Skeleton width={36} height={36} borderRadius={Radii.full} style={heroTint} />
              <Skeleton width={36} height={36} borderRadius={Radii.full} style={heroTint} />
              <Skeleton width={36} height={36} borderRadius={Radii.full} style={heroTint} />
            </View>
          </View>

          <Skeleton width={140} height={12} style={heroTint} />
          <View style={styles.amountRow}>
            <Skeleton width={180} height={34} style={heroTint} />
          </View>
          <View style={styles.summaryRow}>
            <Skeleton width={20} height={20} borderRadius={Radii.full} style={heroTint} />
            <Skeleton width={150} height={12} style={heroTint} />
          </View>
          <View style={styles.pacingTier}>
            <Skeleton width={112} height={16} borderRadius={Radii.full} style={heroTint} />
            <Skeleton width="100%" height={6} borderRadius={Radii.full} style={[heroTint, { marginTop: Spacing.s2 }]} />
            <Skeleton width={188} height={12} style={[heroTint, { marginTop: Spacing.s2 }]} />
          </View>
        </LinearGradient>

        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <View style={styles.sectionTitleRow}>
              <Skeleton width={92} height={14} />
              <Skeleton width={40} height={11} />
            </View>
            <Skeleton width={64} height={24} borderRadius={Radii.full} />
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: Spacing.s2 }}>
            {Array.from({ length: SKELETON_CATEGORY_COUNT }).map((_, index) => (
              <View
                key={index}
                style={[styles.categoryChip, { backgroundColor: ts.bg.surface, borderColor: ts.raw.outline }]}
              >
                <Skeleton width={44} height={44} style={styles.skeletonChipIcon} />
                <Skeleton width="70%" height={12} />
                <Skeleton width="50%" height={10} style={styles.skeletonChipAmount} />
              </View>
            ))}
          </ScrollView>
        </View>

        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <View style={styles.sectionTitleRow}>
              <Skeleton width={84} height={14} />
              <Skeleton width={52} height={18} borderRadius={Radii.full} />
            </View>
            <Skeleton width={56} height={14} />
          </View>
          <View style={styles.transactionList}>
            {Array.from({ length: SKELETON_RECENT_COUNT }).map((_, index) => (
              <View
                key={index}
                style={[styles.transaction, { backgroundColor: ts.bg.surface, borderColor: ts.raw.outline }]}
              >
                <View style={styles.transactionLeft}>
                  <Skeleton width={40} height={40} />
                  <View style={[styles.transactionText, styles.skeletonStack]}>
                    <Skeleton width="60%" height={12} />
                    <Skeleton width="45%" height={10} />
                  </View>
                </View>
                <Skeleton width={56} height={12} />
              </View>
            ))}
          </View>
        </View>
      </ScrollView>
    </View>
  );
}

// Pacing pill. When the cycle is at or past the near limit and the projection is
// computable, the pill states the projected overrun in real currency instead of a
// bare percentage, which is the loss-aversion framing the audit asks for (Screen 2
// line 155). With amounts hidden it falls back to the percentage so the mask is
// never contradicted.
function BudgetPill({
  state,
  percent,
  projection,
}: {
  state: 'on' | 'near' | 'over';
  percent: number;
  projection: string | null;
}) {
  const label = projection
    ? `Trending to exceed by ${projection}`
    : state === 'over' ? `Exceeded (+${Math.max(percent - 100, 1)}%)` : state === 'near' ? `Near Limit (${percent}%)` : 'On Pace';
  const color = state === 'over' ? '#FCA5A5' : state === 'near' ? '#FCD34D' : '#DDD6FE';
  const background = state === 'over' ? 'rgba(244,63,94,0.25)' : state === 'near' ? 'rgba(245,158,11,0.25)' : 'rgba(255,255,255,0.15)';
  return (
    <View style={[styles.budgetPill, { backgroundColor: background }]}>
      <Text style={[styles.budgetPillText, { color }]} numberOfLines={2}>
        {label}
      </Text>
    </View>
  );
}

function TransactionRow({
  expense,
  info,
  visible,
  onPress,
}: {
  expense: Expense;
  info?: CategoryInfo;
  visible: boolean;
  onPress: () => void;
}) {
  const ts = useThemeStyles();
  const { currency, convertAmount } = useSettings();
  const tint = CategoryTints[expense.category as keyof typeof CategoryTints] ?? CategoryTints.other;
  const chip = ts.isDark ? tint.dark : tint.light;
  const converted = convertAmount(expense.amount, expense.currency || currency).amount;

  return (
    <ScalePressable
      accessibilityRole="button"
      accessibilityLabel={`${merchantDisplayName(expense.merchant, info?.title ?? expense.category)}, ${info?.title ?? expense.category}`}
      onPress={onPress}
      style={[styles.transaction, { backgroundColor: ts.bg.surface, borderColor: ts.raw.outline }]}
    >
      <View style={styles.transactionLeft}>
        <View style={[styles.transactionIcon, { backgroundColor: chip[0] }]}>
          <CategoryGlyph iconName={info?.icon_name} size={18} color={chip[1]} />
        </View>
        <View style={styles.transactionText}>
          <View style={styles.transactionTitleRow}>
            <Text style={[styles.transactionTitle, { color: ts.raw.onSurface }]} numberOfLines={1}>
              {merchantDisplayName(expense.merchant, info?.title ?? expense.category)}
            </Text>
            {expense.scanned === 1 ? (
              <View style={[styles.ocrBadge, { backgroundColor: ts.bg.primary10 }]}>
                <Text style={[styles.ocrBadgeText, { color: ts.raw.primary }]}>OCR</Text>
              </View>
            ) : null}
          </View>
          <Text style={[styles.transactionMeta, { color: ts.raw.onSurfaceVariant }]} numberOfLines={1}>
            {info?.title ?? expense.category} • {formatRelativeDateWithTime(expense.date)}
          </Text>
        </View>
      </View>
      <Text style={[styles.transactionAmount, { color: ts.raw.onSurface }]} numberOfLines={1}>
        {visible ? `-${formatCurrency(converted, currency)}` : MASK}
      </Text>
    </ScalePressable>
  );
}

const styles = StyleSheet.create({
  loadingScreen: { flex: 1 },
  // Loading placeholder spacing. Kept here so the skeleton blocks use the same
  // tokens as the real rows they stand in for.
  skeletonStack: { gap: Spacing.s1 },
  skeletonChipIcon: { marginBottom: Spacing.s1 },
  skeletonChipAmount: { marginTop: 2 },
  hero: {
    paddingHorizontal: Spacing.s5,
    paddingBottom: Spacing.s6,
    borderBottomLeftRadius: Radii.xxl,
    borderBottomRightRadius: Radii.xxl,
  },
  heroHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.s4,
  },
  identity: { flexDirection: 'row', alignItems: 'center', flexShrink: 1, minWidth: 0 },
  avatar: {
    width: 40,
    height: 40,
    borderRadius: Radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: { color: AVATAR_INITIAL_COLOR, fontFamily: 'Manrope_700Bold', fontSize: 14 },
  identityText: { marginLeft: Spacing.s3, flexShrink: 1, minWidth: 0 },
  cycleRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s1 },
  cycleLabel: {
    ...Typography.micro,
    fontFamily: 'Manrope_600SemiBold',
    color: 'rgba(233,213,255,0.9)',
    textTransform: 'uppercase',
    letterSpacing: 0.8,
  },
  cycleDot: { width: 5, height: 5, borderRadius: Radii.full, backgroundColor: 'rgba(233,213,255,0.7)' },
  cycleYear: { ...Typography.micro, color: 'rgba(233,213,255,0.7)' },
  profileName: { ...Typography.headlineMd, color: Colors.white },
  heroActions: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s2 },
  glassButton: {
    minWidth: 36,
    minHeight: 36,
    paddingHorizontal: Spacing.s2,
    borderRadius: Radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.12)',
  },
  streakPill: { flexDirection: 'row', gap: Spacing.s1 },
  streakText: { ...Typography.micro, color: '#FCD34D', fontFamily: 'Manrope_700Bold' },
  // Zero-streak badge. Outline only, so it reads as an invitation rather than an
  // achievement, matching the audit's "subdued flame" framing.
  dayOnePill: { borderWidth: 1, borderColor: 'rgba(255,255,255,0.35)', backgroundColor: 'transparent' },
  dayOneText: { ...Typography.micro, color: 'rgba(255,255,255,0.85)', fontFamily: 'Manrope_600SemiBold' },
  bellBadge: {
    position: 'absolute',
    top: 2,
    right: 2,
    minWidth: 16,
    height: 16,
    paddingHorizontal: 3,
    borderRadius: Radii.full,
    backgroundColor: '#F43F5E',
    alignItems: 'center',
    justifyContent: 'center',
  },
  bellBadgeText: { color: Colors.white, fontFamily: 'Manrope_700Bold', fontSize: 9, lineHeight: 12 },
  outflowLabel: { ...Typography.labelMd, color: 'rgba(255,255,255,0.7)', flexShrink: 1 },
  // Pacing tier: pill, track and burn rate grouped as one block, separated from
  // the total above by the same 16pt rhythm the pair uses between hero blocks.
  pacingTier: { marginTop: Spacing.s4, gap: Spacing.s2 },
  paceLine: { ...Typography.micro, color: 'rgba(255,255,255,0.75)', fontFamily: 'Manrope_500Medium' },
  budgetPill: {
    alignSelf: 'flex-start',
    maxWidth: '100%',
    paddingHorizontal: Spacing.s2,
    paddingVertical: 2,
    borderRadius: Radii.full,
  },
  budgetPillText: { ...Typography.micro, fontFamily: 'Manrope_600SemiBold' },
  amountRow: { flexDirection: 'row', alignItems: 'baseline', gap: Spacing.s2, marginTop: Spacing.s1 },
  // Two column hero balance: the outflow total on the left, the real inflow and net on
  // the right, so neither half of the gradient card is dead space at any width. The
  // columns wrap at 320pt rather than squeezing the amount below a readable size.
  balanceRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-end', justifyContent: 'space-between', gap: Spacing.s4, marginTop: Spacing.s1 },
  balancePrimary: { flexGrow: 1, flexShrink: 1, flexBasis: 180, minWidth: 0 },
  balanceSecondary: { alignItems: 'flex-end', gap: 2, flexShrink: 0, maxWidth: '100%' },
  balanceNetLabel: { marginTop: Spacing.s1 },
  balanceNetValue: { fontFamily: 'Manrope_700Bold' },
  amount: { ...Typography.displayLg, color: Colors.white, letterSpacing: -0.5, flexShrink: 1 },
  summaryRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: Spacing.s4,
    marginTop: Spacing.s3,
    paddingTop: Spacing.s3,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255,255,255,0.15)',
  },
  summaryItem: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s1, flexShrink: 1 },
  incomeIcon: {
    width: 20,
    height: 20,
    borderRadius: Radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(16,185,129,0.2)',
  },
  summaryLabel: { ...Typography.labelMd, color: 'rgba(255,255,255,0.7)' },
  summaryValue: { ...Typography.labelMd, fontFamily: 'Manrope_700Bold', color: Colors.white },
  budgetTrack: {
    height: 6,
    borderRadius: Radii.full,
    overflow: 'hidden',
    marginTop: Spacing.s4,
    backgroundColor: 'rgba(0,0,0,0.25)',
  },
  budgetFill: { height: '100%', borderRadius: Radii.full },
  insight: {
    marginTop: Spacing.s4,
    padding: Spacing.s3,
    minHeight: 44,
    borderRadius: Radii.md,
    backgroundColor: 'rgba(255,255,255,0.10)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.15)',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.s2,
  },
  insightLeft: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s2, flex: 1, minWidth: 0 },
  insightDark: { backgroundColor: 'rgba(255,255,255,0.05)' },
  insightText: { ...Typography.labelMd, fontFamily: 'Manrope_600SemiBold', color: Colors.white, flex: 1 },
  errorBanner: {
    marginHorizontal: Spacing.s5,
    marginTop: Spacing.s3,
    padding: Spacing.s3,
    borderRadius: Radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.s2,
  },
  errorLeft: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s2, flex: 1, minWidth: 0 },
  errorText: { ...Typography.micro, flex: 1 },
  section: { marginTop: Spacing.s6, paddingHorizontal: Spacing.s5 },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.s3,
    gap: Spacing.s2,
  },
  sectionTitleRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s2, flex: 1, minWidth: 0 },
  recapAction: { flexShrink: 0 },
  sectionTitle: { ...Typography.labelBold },
  sectionMeta: { ...Typography.micro },
  // Category chip, sized so a name is never hidden. 96pt wide by at least 64pt
  // tall clears the audit's 88x64 floor (Screen 2 line 159) and gives a two line
  // name room to finish; the row scrolls horizontally instead of compressing.
  categoryChip: {
    width: 96,
    minHeight: 64,
    padding: Spacing.s2,
    borderRadius: Radii.md,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  categoryIcon: {
    width: 44,
    height: 44,
    borderRadius: Radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: Spacing.s1,
  },
  categoryName: { ...Typography.labelMd, fontFamily: 'Manrope_600SemiBold' },
  categoryAmount: { ...Typography.micro, fontFamily: 'Manrope_700Bold', marginTop: 2 },
  countBadge: { paddingHorizontal: Spacing.s2, paddingVertical: 2, borderRadius: Radii.full },
  countBadgeText: { ...Typography.micro, fontFamily: 'Manrope_600SemiBold' },
  seeAll: { flexDirection: 'row', alignItems: 'center', gap: 2, minHeight: 44 },
  seeAllText: { ...Typography.labelMd, fontFamily: 'Manrope_700Bold' },
  transactionList: { gap: Spacing.s2 },
  transaction: {
    padding: Spacing.s3,
    borderRadius: Radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.s2,
  },
  transactionLeft: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3, flex: 1, minWidth: 0 },
  transactionIcon: {
    width: 40,
    height: 40,
    borderRadius: Radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  transactionText: { flex: 1, minWidth: 0 },
  transactionTitleRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s1 },
  transactionTitle: { ...Typography.labelMd, fontFamily: 'Manrope_700Bold', flexShrink: 1 },
  ocrBadge: { paddingHorizontal: Spacing.s1, borderRadius: 4 },
  ocrBadgeText: { ...Typography.micro, fontFamily: 'Manrope_700Bold', fontSize: 10, lineHeight: 12 },
  transactionMeta: { ...Typography.micro },
  transactionAmount: { ...Typography.labelMd, fontFamily: 'Manrope_700Bold', flexShrink: 0 },
  // First Step card. Replaces the dashed zero state; a solid card with a real
  // primary action, per audit Screen 2 lines 143 to 148.
  firstStep: {
    padding: Spacing.s5,
    borderRadius: Radii.md,
    borderWidth: 1,
    alignItems: 'center',
  },
  firstStepIcon: {
    width: 48,
    height: 48,
    borderRadius: Radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: Spacing.s2,
  },
  firstStepTitle: { ...Typography.labelMd, fontFamily: 'Manrope_700Bold' },
  firstStepBody: { ...Typography.micro, textAlign: 'center', marginTop: Spacing.s1, maxWidth: 240 },
  // TEMPORARY H6 dev-only control. Subdued, separated from canonical sections.
  devResetSection: {
    marginTop: Spacing.s8,
    paddingHorizontal: Spacing.s5,
    alignItems: 'center',
  },
  devResetDivider: { width: '100%', height: 1, marginBottom: Spacing.s3 },
  devResetNote: { ...Typography.micro, textAlign: 'center', marginBottom: Spacing.s2 },
  devResetButton: {
    minHeight: 44,
    paddingHorizontal: Spacing.s4,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderStyle: 'dashed',
    borderRadius: Radii.md,
  },
  devResetButtonPressed: { opacity: 0.6 },
  devResetButtonText: { ...Typography.labelMd, fontFamily: 'Manrope_600SemiBold' },
});
