import { useUISettingsStore } from '@/state/uiSettingsStore';
import { afterEach, describe, expect, it } from 'vitest';

describe('UI settings persistence', () => {
  afterEach(() => {
    useUISettingsStore.setState(useUISettingsStore.getInitialState());
    useUISettingsStore.persist.clearStorage();
  });

  it('restores the view and appearance without saving searches or the selected responsibility', async () => {
    const store = useUISettingsStore.getState();
    store.setReduceTransparency(true);
    store.setActiveView('autonomy');
    store.setAutonomyArea('calendar');
    store.setSearchTerm('private appointment');

    // _document reads this key before the store hydrates.
    const saved = localStorage.getItem('ui-settings')!;
    const { state } = JSON.parse(saved);
    expect(state.reduceTransparency).toBe(true);
    expect(state).not.toHaveProperty('searchTerm');
    expect(state).not.toHaveProperty('autonomyArea');

    useUISettingsStore.setState(useUISettingsStore.getInitialState());
    localStorage.setItem('ui-settings', saved);
    await useUISettingsStore.persist.rehydrate();
    expect(useUISettingsStore.getState()).toMatchObject({
      activeView: 'autonomy',
      reduceTransparency: true,
      searchTerm: '',
      autonomyArea: 'automations',
    });
  });
});
