const api = globalThis.browser ?? chrome;
const statusText = document.querySelector('#status');
const button = document.querySelector('button');
const details = document.querySelector('#details');
async function show() {
  const state = await api.runtime.sendMessage({ operation: 'status' });
  if (!state) {
    statusText.textContent =
      'In Daedalus Chat, choose Share browser tab and connect your chat first.';
    return;
  }
  if (!state.origin) {
    statusText.textContent =
      'Open the signed-in HTTPS page you want to share and click the extension again.';
    return;
  }
  statusText.textContent =
    (state.shared ? 'Sharing ' : 'Share ') +
    state.origin +
    ' with ' +
    state.chat +
    (state.shared ? '.' : '?');
  details.textContent =
    'The agent can read visible text and scroll for up to 15 minutes. Chat asks you to approve each click or search. Only share a trusted site.';
  button.hidden = false;
  button.textContent = state.shared ? 'Stop sharing' : 'Share this tab';
  button.onclick = async () => {
    button.disabled = true;
    const ok = await api.runtime.sendMessage({
      operation: state.shared ? 'detach' : 'attach',
      origin: state.origin,
      tabId: state.tabId,
      pair: state.pair,
    });
    if (ok) window.close();
    else unavailable();
  };
}
function unavailable() {
  statusText.textContent = 'Could not connect. Reopen Chat and try again.';
  details.textContent = '';
  button.hidden = true;
}
show().catch(unavailable);
