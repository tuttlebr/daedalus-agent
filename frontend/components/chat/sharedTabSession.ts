export type TabCommand = {
  operation: 'observe' | 'scroll' | 'click' | 'type';
  id: string;
  role?: string;
  label?: string;
  text?: string;
  remainingMs: number;
  expires?: number;
};

export async function downloadExtension() {
  if (location.protocol !== 'https:') throw new Error();
  const { zipSync, strToU8 } = await import('fflate');
  const manifest = {
    name: 'Daedalus Tab Share',
    version: '1.0.0',
    manifest_version: 3,
    permissions: ['activeTab', 'scripting', 'storage'],
    background: {
      service_worker: 'worker.js',
      scripts: ['config.js', 'worker.js'],
    },
    action: {
      default_title: 'Share with Daedalus',
      default_popup: 'popup.html',
    },
    content_scripts: [
      {
        matches: ['https://' + location.hostname + '/*'],
        js: ['config.js', 'chat.js'],
      },
    ],
  };
  const files: Record<string, Uint8Array> = {
    'manifest.json': strToU8(JSON.stringify(manifest, null, 2)),
    'config.js': strToU8(
      'globalThis.CHAT_ORIGIN = ' + JSON.stringify(location.origin) + ';',
    ),
  };
  await Promise.all(
    ['chat.js', 'worker.js', 'popup.html', 'popup.js'].map(async (file) => {
      const response = await fetch('/tab-share/' + file, { redirect: 'error' });
      if (!response.ok) throw new Error();
      files[file] = new Uint8Array(await response.arrayBuffer());
    }),
  );
  const link = document.createElement('a');
  link.href = URL.createObjectURL(
    new Blob([new Uint8Array(zipSync(files))], { type: 'application/zip' }),
  );
  link.download = 'daedalus-tab-share.zip';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}

function token() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

export type ShareStatus = {
  stage: 'connecting' | 'waiting' | 'shared' | 'ended';
  origin?: string;
  error?: string;
  approval?: TabCommand;
};

type ExtensionReply = {
  armed?: boolean;
  busy?: boolean;
  text?: string;
  controls?: unknown[];
} | null;

export class SharedTabSession {
  private readonly token = token();
  private stopped = false;
  private origin = '';
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: {
    request: string;
    finish: (value: ExtensionReply) => void;
  };
  private approve?: (allow: boolean) => void;
  constructor(
    private conversationId: string,
    private update: (status: ShareStatus) => void,
  ) {}

  private receive = ({ source, origin, data }: MessageEvent) => {
    if (
      source !== window ||
      origin !== location.origin ||
      data?.source !== 'daedalus-extension' ||
      data.token !== this.token ||
      this.stopped
    )
      return;
    if (data.event === 'ended') this.stop();
    else if (
      data.event === 'attached' &&
      !this.origin &&
      typeof data.origin === 'string' &&
      data.origin.startsWith('https://')
    ) {
      this.origin = data.origin;
      void this.connect().catch(() =>
        this.stop('The tab disconnected. Reconnect to share again.'),
      );
    } else if (this.pending && data.request === this.pending.request)
      this.pending.finish(data.response);
  };

  private send(operation: string, command?: TabCommand) {
    const request = token();
    return new Promise<ExtensionReply>((resolve) => {
      const finish = (response: ExtensionReply) => {
        clearTimeout(timeout);
        this.pending = undefined;
        resolve(response);
      };
      const timeout = setTimeout(() => finish(null), command ? 5500 : 1800);
      this.pending = { request, finish };
      window.postMessage(
        {
          source: 'daedalus-chat',
          token: this.token,
          operation,
          command,
          request,
        },
        location.origin,
      );
    });
  }

  private async relay(operation: string, fields: Record<string, unknown> = {}) {
    const response = await fetch('/api/chat/shared-tab', {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversationId: this.conversationId,
        token: this.token,
        operation,
        ...fields,
      }),
      keepalive: operation === 'stop',
      signal: AbortSignal.timeout(14000),
    });
    if (!response.ok) throw new Error();
    return response.json();
  }

  async arm() {
    window.addEventListener('message', this.receive);
    window.addEventListener('pagehide', this.stopOnLeave);
    this.update({ stage: 'connecting' });
    const result = await this.send('arm');
    if (this.stopped || this.origin) return;
    if (!result?.armed)
      return this.stop(
        result?.busy
          ? 'Another tab is connected or waiting. Stop sharing there first.'
          : 'Install the extension, allow it on this Chat site and reload Chat.',
      );
    this.update({ stage: 'waiting' });
    this.timer = setTimeout(
      () => this.stop('The connection request expired. Connect again.'),
      120000,
    );
  }

  decide(allowed: boolean) {
    this.approve?.(allowed);
  }

  private async run(command: TabCommand, elapsed: number) {
    const expires =
      Date.now() + Math.min(22000, command.remainingMs - elapsed - 1000);
    if (!Number.isFinite(expires) || expires <= Date.now()) return;
    if (command.operation === 'click' || command.operation === 'type') {
      const allowed = await new Promise<boolean>((resolve) => {
        const timeout = setTimeout(
          () => this.decide(false),
          Math.min(18000, expires - Date.now()),
        );
        this.approve = (answer) => {
          clearTimeout(timeout);
          this.approve = undefined;
          resolve(answer);
        };
        this.update({
          stage: 'shared',
          origin: this.origin,
          approval: command,
        });
      });
      if (this.stopped) return;
      this.update({ stage: 'shared', origin: this.origin });
      if (!allowed) return;
    }
    if (this.stopped || expires <= Date.now()) return;
    return this.send('run', { ...command, expires });
  }

  private async connect() {
    clearTimeout(this.timer);
    const { active } = await this.relay('start', { origin: this.origin });
    if (this.stopped) {
      await this.relay('stop');
      return;
    }
    if (!active) return this.stop(undefined, false);
    this.timer = setTimeout(() => this.stop(), 900000);
    this.update({ stage: 'shared', origin: this.origin });
    while (!this.stopped) {
      const start = Date.now();
      const { active, command } = await this.relay('poll');
      if (!active) return this.stop(undefined, false);
      if (!command || this.stopped) continue;
      const snapshot = await this.run(command, Date.now() - start);
      if (!this.stopped)
        await this.relay('reply', {
          id: command.id,
          ...(snapshot ? { snapshot } : { denied: true }),
        });
    }
  }

  private stopOnLeave = () => this.stop();
  stop(error?: string, notifyRelay = true) {
    if (this.stopped) return;
    this.stopped = true;
    this.decide(false);
    this.pending?.finish(null);
    clearTimeout(this.timer);
    window.removeEventListener('message', this.receive);
    window.removeEventListener('pagehide', this.stopOnLeave);
    window.postMessage(
      { source: 'daedalus-chat', token: this.token, operation: 'stop' },
      location.origin,
    );
    if (notifyRelay && this.origin) void this.relay('stop').catch(() => {});
    this.update({ stage: 'ended', error });
  }
}
