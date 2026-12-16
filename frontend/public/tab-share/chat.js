// Runs only on the Chat host. The match pattern alone cannot pin the port.
if (location.origin === globalThis.CHAT_ORIGIN && window === window.top) {
  const api = globalThis.browser ?? chrome;
  function forward(message) {
    window.postMessage(
      { source: 'daedalus-extension', ...message },
      location.origin,
    );
  }
  window.addEventListener('message', async ({ source, origin, data }) => {
    if (
      source !== window ||
      origin !== location.origin ||
      data?.source !== 'daedalus-chat'
    )
      return;
    const { request, token, operation, command } = data;
    try {
      const response = await api.runtime.sendMessage({
        token,
        operation,
        command,
      });
      forward({ token, request, response });
    } catch {
      forward({ token, request, response: null });
    }
  });
  api.runtime.onMessage.addListener(({ token, event, origin }) => {
    forward({ token, event, origin });
  });
}
