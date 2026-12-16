// Firefox loads config.js in the background page. Chromium starts a service worker.
if (typeof importScripts === 'function') importScripts('config.js');
const api = globalThis.browser ?? chrome;
const chat = globalThis.CHAT_ORIGIN;
const storage = api.storage.session;

async function stop(session) {
  await storage.remove('sharing');
  await api.tabs
    .sendMessage(session.chatId, { token: session.token, event: 'ended' })
    .catch(() => {});
}
async function current() {
  const { sharing } = await storage.get('sharing');
  if (sharing && Date.now() >= sharing.expires) {
    await stop(sharing);
    return;
  }
  return sharing;
}
function site(url) {
  if (!url?.startsWith('https://')) return;
  const origin = new URL(url).origin;
  return origin === chat ? undefined : origin;
}
async function popup(message, session) {
  if (!session) return;
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  const origin = site(tab?.url);
  if (message.operation === 'status') {
    return {
      chat,
      origin: session.origin || origin,
      tabId: session.targetId ?? tab?.id,
      shared: !!session.origin,
      pair: session.pair,
    };
  }
  if (message.pair !== session.pair) return;
  if (message.operation === 'detach') {
    await stop(session);
    return true;
  }
  if (
    message.operation !== 'attach' ||
    session.origin ||
    !origin ||
    origin !== message.origin ||
    tab.id !== message.tabId ||
    tab.incognito !== session.incognito
  )
    return;
  Object.assign(session, {
    targetId: tab.id,
    origin,
    expires: Date.now() + 900000,
  });
  await storage.set({ sharing: session });
  try {
    await api.tabs.sendMessage(session.chatId, {
      token: session.token,
      event: 'attached',
      origin,
    });
    await api.tabs.update(session.chatId, { active: true });
    return true;
  } catch {
    await stop(session);
  }
}

async function handle(message, sender) {
  const session = await current();
  if (sender.url === api.runtime.getURL('popup.html'))
    return popup(message, session);
  if (
    !sender.tab ||
    sender.frameId !== 0 ||
    new URL(sender.url).origin !== chat
  )
    return;
  const { operation, token, command } = message;
  if (operation === 'arm') {
    if (!/^[a-f0-9]{64}$/.test(token) || session) return { busy: true };
    await storage.set({
      sharing: {
        chatId: sender.tab.id,
        incognito: sender.tab.incognito,
        token,
        pair: crypto.randomUUID(),
        expires: Date.now() + 120000,
      },
    });
    return { armed: true };
  }
  if (!session || token !== session.token || sender.tab.id !== session.chatId)
    return;
  if (operation === 'stop') {
    await stop(session);
    return true;
  }
  if (
    operation !== 'run' ||
    !session.origin ||
    !command ||
    !/^[a-f0-9]{32}$/.test(command.id) ||
    command.id === session.last
  )
    return;
  session.last = command.id;
  await storage.set({ sharing: session });
  const target = await api.tabs.get(session.targetId);
  if (site(target.url) !== session.origin) {
    await stop(session);
    return;
  }
  const [result] = await api.scripting.executeScript({
    target: { tabId: session.targetId },
    func: interact,
    args: [
      session.origin,
      session.pair,
      Math.min(session.expires, command.expires),
      command,
    ],
  });
  return result?.result;
}

// Serialize permission changes and actions, including browser navigation events.
let queue = Promise.resolve();
function enqueue(fn) {
  queue = queue.then(fn).catch(() => null);
  return queue;
}
api.runtime.onMessage.addListener((message, sender, respond) => {
  enqueue(() => handle(message, sender)).then((value) =>
    respond(value ?? null),
  );
  return true;
});
api.tabs.onRemoved.addListener((id) =>
  enqueue(async () => {
    const session = await current();
    if (session && (session.targetId === id || session.chatId === id))
      await stop(session);
  }),
);
api.tabs.onUpdated.addListener((id, info) => {
  if (!info.url && !info.status) return;
  enqueue(async () => {
    const session = await current();
    if (!session) return;
    if (id === session.chatId && info.status === 'loading')
      return stop(session);
    if (id === session.targetId) {
      const tab = await api.tabs.get(id);
      if (site(info.url || tab.url) !== session.origin) await stop(session);
    }
  });
});

// Only this packaged function runs in the selected tab, in the extension's
// isolated world. References are local to the current document and pairing.
async function interact(origin, pair, expires, command) {
  const valid = () =>
    location.origin === origin && Date.now() < expires && window === window.top;
  const excluded =
    'script,style,noscript,textarea,select,option,[contenteditable],[hidden],[aria-hidden="true"],[inert]';
  const visible = (el) => {
    if (
      !el?.isConnected ||
      el.closest(excluded) ||
      !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    )
      return false;
    const r = el.getBoundingClientRect();
    return (
      r.width > 0 &&
      r.height > 0 &&
      r.bottom > 0 &&
      r.top < innerHeight &&
      r.left < innerWidth &&
      r.right > 0
    );
  };
  const sensitive = () =>
    Array.from(
      document.querySelectorAll(
        'input[type=password],input[autocomplete~="one-time-code"],input[autocomplete*="cc-"],input[autocomplete*="password"]',
      ),
    ).some((el) =>
      el.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
    );
  function describe(el) {
    if (
      !visible(el) ||
      el.matches(':disabled,[aria-disabled=true]') ||
      el
        .closest('form')
        ?.querySelector(
          'input[type=password],input[autocomplete~="one-time-code"]',
        )
    )
      return;
    const label = (el.getAttribute('aria-label') || el.innerText || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (label.length > 100) return;
    if (el.matches('input[type=search]') && !el.readOnly)
      return { role: 'searchbox', label: label || 'Search' };
    if (!label || el.matches('input')) return;
    if (el.matches('a[href]')) {
      if (
        el.origin !== origin ||
        el.hasAttribute('download') ||
        (el.target && el.target !== '_self')
      )
        return;
      return { role: 'link', label, href: el.href };
    }
    if (el.matches('button,[role=button]')) return { role: 'button', label };
  }
  if (!valid() || sensitive()) return;
  const state = globalThis.daedalusRefs;
  delete globalThis.daedalusRefs;
  if (command.operation === 'scroll') {
    if (!Number.isInteger(command.delta) || Math.abs(command.delta) > 4000)
      return;
    window.scrollBy({ top: command.delta, behavior: 'instant' });
  } else if (command.operation === 'click' || command.operation === 'type') {
    if (state?.pair !== pair) return;
    const seen = state.controls.get(command.ref);
    if (!seen) return;
    const { el, href } = seen;
    const now = describe(el);
    if (
      !now ||
      now.role !== command.role ||
      now.label !== command.label ||
      now.href !== href ||
      now.role !== seen.role ||
      now.label !== seen.label
    )
      return;
    if (command.operation === 'click' && now.role !== 'searchbox') el.click();
    else if (
      command.operation === 'type' &&
      now.role === 'searchbox' &&
      typeof command.text === 'string' &&
      command.text.length <= 200
    ) {
      el.value = command.text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else return;
  } else if (command.operation !== 'observe') return;

  if (command.operation !== 'observe')
    await new Promise((resolve) => setTimeout(resolve, 300));
  if (!valid() || sensitive() || !document.body) return;
  const controls = [];
  const refs = new Map();
  const prefix = crypto.randomUUID().slice(0, 8);
  for (const el of document.querySelectorAll(
    'a[href],button,[role=button],input[type=search]',
  )) {
    const control = describe(el);
    if (!control) continue;
    const ref = prefix + '-' + controls.length;
    refs.set(ref, { el, ...control });
    controls.push({ ref, label: control.label, role: control.role });
    if (controls.length >= 40) break;
  }
  globalThis.daedalusRefs = { pair, controls: refs };
  let text = '';
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let i = 0; i < 20000 && text.length < 6000 && walker.nextNode(); i++) {
    const node = walker.currentNode;
    if (
      !node.data.trim() ||
      !visible(node.parentElement) ||
      node.parentElement.closest('input')
    )
      continue;
    range.selectNodeContents(node);
    const r = range.getBoundingClientRect();
    if (
      r.width &&
      r.height &&
      r.bottom > 0 &&
      r.top < innerHeight &&
      r.left < innerWidth &&
      r.right > 0
    )
      text += node.data.trim().slice(0, 6000) + '\n';
  }
  return { text: text.slice(0, 6000), controls };
}
