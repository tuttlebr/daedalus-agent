/**
 * UI Settings Store - Zustand-based state management for UI preferences
 *
 * This store manages UI-related state that was previously in HomeContext,
 * keeping it separate from conversation data for cleaner separation of concerns.
 *
 * @requires zustand - Run: npm install zustand
 */
import type { Responsibility } from '@/types/autonomy';

import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { subscribeWithSelector } from 'zustand/middleware';

// ============================================================================
// Types
// ============================================================================

export const APP_VIEWS = ['chat', 'create', 'autonomy'] as const;
export type AppView = (typeof APP_VIEWS)[number];

export function isAppView(value: unknown): value is AppView {
  return APP_VIEWS.some((view) => view === value);
}

export interface UISettingsState {
  // Theme
  lightMode: 'system' | 'light' | 'dark';
  // Opaque materials. WebKit does not expose the system's Reduce
  // Transparency setting to pages, so the app offers the same choice.
  reduceTransparency: boolean;

  // Primary view tab
  activeView: AppView;
  autonomyArea: Responsibility;

  // Chat UI
  showChatbar: boolean;
  chatbarWidth: number;

  // Intermediate Steps
  enableIntermediateSteps: boolean;

  // Search
  searchTerm: string;
}

export interface UISettingsActions {
  // Theme
  setLightMode: (mode: 'system' | 'light' | 'dark') => void;
  setReduceTransparency: (reduce: boolean) => void;

  // View tab
  setActiveView: (view: AppView) => void;
  setAutonomyArea: (area: Responsibility) => void;

  // Chat UI
  setShowChatbar: (show: boolean) => void;
  toggleChatbar: () => void;
  setChatbarWidth: (width: number) => void;

  // Intermediate Steps
  setEnableIntermediateSteps: (enabled: boolean) => void;

  // Search
  setSearchTerm: (term: string) => void;
}

export type UISettingsStore = UISettingsState & UISettingsActions;

// ============================================================================
// Default Values
// ============================================================================

const initialState: UISettingsState = {
  lightMode: 'system',
  reduceTransparency: false,
  activeView: 'chat',
  autonomyArea: 'automations',
  showChatbar: false,
  chatbarWidth: 280,
  enableIntermediateSteps: true,
  searchTerm: '',
};

// ============================================================================
// Store
// ============================================================================

export const useUISettingsStore = create<UISettingsStore>()(
  subscribeWithSelector(
    persist(
      (set) => ({
        // Initial state
        ...initialState,

        // ======================================================================
        // Theme
        // ======================================================================

        setLightMode: (mode) => set({ lightMode: mode }),

        setReduceTransparency: (reduce) => set({ reduceTransparency: reduce }),

        // ======================================================================
        // View tab
        // ======================================================================

        setActiveView: (view) => set({ activeView: view }),
        setAutonomyArea: (autonomyArea) => set({ autonomyArea }),

        // ======================================================================
        // Chat UI
        // ======================================================================

        setShowChatbar: (show) => set({ showChatbar: show }),

        toggleChatbar: () =>
          set((state) => ({ showChatbar: !state.showChatbar })),

        setChatbarWidth: (width) => set({ chatbarWidth: width }),

        // ======================================================================
        // Intermediate Steps
        // ======================================================================

        setEnableIntermediateSteps: (enabled) =>
          set({ enableIntermediateSteps: enabled }),

        // ======================================================================
        // Search
        // ======================================================================

        setSearchTerm: (term) => set({ searchTerm: term }),
      }),
      {
        name: 'ui-settings',
        storage: createJSONStorage(() => localStorage),
        // Older sessions can point at the retired Memory or Connections tab.
        merge: (persisted, current) => {
          const saved = persisted as Partial<UISettingsState> | undefined;
          return {
            ...current,
            ...saved,
            activeView: isAppView(saved?.activeView)
              ? saved.activeView
              : current.activeView,
          };
        },
        // Only persist certain fields
        partialize: (state) => ({
          lightMode: state.lightMode,
          reduceTransparency: state.reduceTransparency,
          activeView: state.activeView,
          showChatbar: state.showChatbar,
          chatbarWidth: state.chatbarWidth,
          enableIntermediateSteps: state.enableIntermediateSteps,
        }),
      },
    ),
  ),
);

// ============================================================================
// DevTools
// ============================================================================

if (typeof window !== 'undefined' && process.env.NODE_ENV === 'development') {
  (window as any).__uiSettingsStore = useUISettingsStore;
}
