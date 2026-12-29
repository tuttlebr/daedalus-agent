import { isValidConversationId } from '@/server/chat/conversationId';
import { isAppView, type AppView } from '@/state/uiSettingsStore';

export interface AppDeepLink {
  conversationId?: string;
  view?: AppView | 'memory' | 'connections';
}

/**
 * Links Daedalus hands to API clients, such as an approval waiting in
 * `/?conversation=<id>` or `/?view=connections`. They only select what the
 * signed-in user can already open; an unknown or foreign conversation ID is
 * ignored by the caller's ownership-checked history.
 */
export function readAppDeepLink(search: string): AppDeepLink {
  const params = new URLSearchParams(search);
  const conversationId = params.get('conversation');
  const view = params.get('view');
  return {
    ...(isValidConversationId(conversationId) ? { conversationId } : {}),
    ...(isAppView(view) || view === 'memory' || view === 'connections'
      ? { view }
      : {}),
  };
}

/** Remove deep-link parameters so a reload does not repeat them. */
export function clearAppDeepLink(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('conversation') && !url.searchParams.has('view'))
    return;
  url.searchParams.delete('conversation');
  url.searchParams.delete('view');
  window.history.replaceState(
    window.history.state,
    '',
    `${url.pathname}${url.search}${url.hash}`,
  );
}
