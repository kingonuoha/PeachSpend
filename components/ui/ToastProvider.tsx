import React, { createContext, useCallback, useContext, useMemo } from 'react';
import { Toaster, toast as sonnerToast } from 'sonner-native';
import { AlertCircle, CheckCircle2, Info } from 'lucide-react-native';
import { FadeInUp, FadeOutUp } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Radii, Spacing, Typography } from '../../constants/tokens';
import { Motion } from '../../constants/motion';
import { useThemeStyles } from '../../hooks/useThemeStyles';

type ToastType = 'success' | 'error' | 'info';

interface ToastContextType {
  showToast: (message: string, type?: ToastType) => void;
}

const ToastContext = createContext<ToastContextType | undefined>(undefined);

export const useToast = () => {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return context;
};

// Phase 21 M1 (Issue 8). The toast surface is `sonner-native`, which owns the
// gesture, the stacking and the Reanimated enter/exit. This provider keeps the
// existing `useToast().showToast(message, type)` contract so no caller changes,
// and supplies the app's theme, the real top safe-area inset, and the shared
// motion durations.
//
// It deliberately holds no animation state of its own: the previous build drove a
// shared translate value from JS and scheduled the teardown back through a worklet
// bridge, which is the pattern Phase 21 removes. Nothing here runs on a worklet.
const TOAST_DURATION_MS = 4000;
const TOAST_MAX_VISIBLE = 3;

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const ts = useThemeStyles();
  const insets = useSafeAreaInsets();

  const icons = useMemo(() => ({
    success: <CheckCircle2 size={20} color={ts.raw.statusSuccessText} />,
    error: <AlertCircle size={20} color={ts.raw.danger} />,
    warning: <AlertCircle size={20} color={ts.raw.warningContainerText} />,
    info: <Info size={20} color={ts.raw.primary} />,
  }), [ts.raw.statusSuccessText, ts.raw.danger, ts.raw.warningContainerText, ts.raw.primary]);

  const animation = useMemo(() => ({
    enter: FadeInUp.duration(Motion.duration.sheetEnter).easing(Motion.easing.enter),
    exit: FadeOutUp.duration(Motion.duration.sheetExit).easing(Motion.easing.exit),
  }), []);

  const toastOptions = useMemo(() => ({
    style: {
      backgroundColor: ts.bg.surfaceContainerHighest,
      borderRadius: Radii.md,
      borderWidth: 1,
      borderColor: ts.border.card,
      paddingHorizontal: Spacing.s4,
      paddingVertical: Spacing.s3,
    },
    titleStyle: {
      ...Typography.labelLg,
      color: ts.text.onSurface,
    },
    descriptionStyle: {
      ...Typography.labelMd,
      color: ts.text.onSurfaceVariant,
    },
  }), [ts]);

  const showToast = useCallback((message: string, type: ToastType = 'info') => {
    const options = { duration: TOAST_DURATION_MS };
    if (type === 'success') {
      sonnerToast.success(message, options);
      return;
    }
    if (type === 'error') {
      sonnerToast.error(message, options);
      return;
    }
    sonnerToast.info(message, options);
  }, []);

  const value = useMemo(() => ({ showToast }), [showToast]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <Toaster
        position="top-center"
        // `offset` is an absolute distance from the window edge, not an addition to
        // the safe-area inset, so the inset is included here rather than left to the
        // library default.
        offset={insets.top + Spacing.s2}
        duration={TOAST_DURATION_MS}
        visibleToasts={TOAST_MAX_VISIBLE}
        enableStacking
        gap={Spacing.s2}
        swipeToDismissDirection="up"
        pauseWhenPageIsHidden
        theme={ts.isDark ? 'dark' : 'light'}
        icons={icons}
        animation={animation}
        toastOptions={toastOptions}
        style={{ maxWidth: 520 }}
      />
    </ToastContext.Provider>
  );
};
