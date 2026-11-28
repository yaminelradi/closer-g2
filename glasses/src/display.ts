import {
  AudioInputSource,
  OsEventTypeList,
  StartUpPageCreateResult,
  waitForEvenAppBridge,
  type EvenAppBridge,
  type EvenHubEvent,
  type ListContainerProperty,
  type TextContainerProperty,
} from '@evenrealities/even_hub_sdk';

/** What one screen on the lens shows. Either a text body or a selectable list. */
export interface Screen {
  header: string;
  body?: string;
  list?: string[];
  footer: string;
}

export type Input =
  | { kind: 'click'; index?: number }
  | { kind: 'double' }
  | { kind: 'up' }
  | { kind: 'down' }
  | { kind: 'longPress' };

export type MicRole = 'self' | 'other' | 'unknown';

export interface Display {
  readonly name: string;
  show(screen: Screen): Promise<void>;
  onInput(cb: (input: Input) => void): void;
  startMic(onPcm: (pcm: Uint8Array, role: MicRole) => void): Promise<boolean>;
  stopMic(): Promise<void>;
}

// Lens is 576 x 288. Header / body / footer bands.
const W = 576;
const HEADER = { x: 0, y: 0, w: W, h: 38 };
const BODY = { x: 0, y: 40, w: W, h: 200 };
const FOOTER = { x: 0, y: 244, w: W, h: 44 };
const ID = { header: 1, body: 2, footer: 3, list: 4 };

const DRAW_TIMEOUT_MS = 4000;
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no answer from the glasses in ${ms} ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

// Text containers reject more than 999 bytes; we stay well under.
const clip = (s: string, max = 600) => {
  const bytes = new TextEncoder().encode(s);
  if (bytes.length <= max) return s;
  return new TextDecoder().decode(bytes.slice(0, max - 3)).replace(/�+$/, '') + '...';
};

function text(id: number, name: string, box: typeof HEADER, content: string, capture: boolean, color: number, z: number): TextContainerProperty {
  return {
    xPosition: box.x,
    yPosition: box.y,
    width: box.w,
    height: box.h,
    containerID: id,
    containerName: name,
    content: clip(content),
    textColor: color,
    isEventCapture: capture ? 1 : 0,
    paddingLength: 4,
    zOrderIndex: z,
  } as TextContainerProperty;
}

// ---------------------------------------------------------------------------
// Real glasses / simulator, through the Even Hub bridge
// ---------------------------------------------------------------------------

export class EvenDisplay implements Display {
  readonly name = 'even';
  private started = false;
  private layout: 'text' | 'list' | null = null;
  private last: Screen | null = null;
  private inputCb: ((i: Input) => void) | null = null;
  private micCb: ((pcm: Uint8Array, role: MicRole) => void) | null = null;
  private micOn = false;

  constructor(private bridge: EvenAppBridge) {
    bridge.onEvenHubEvent((e) => this.handle(e));
  }

  static async connect(timeoutMs = 2500): Promise<EvenDisplay | null> {
    // The Even app (and the simulator) inject flutter_inappwebview. A plain browser doesn't.
    const host = () => (window as unknown as { flutter_inappwebview?: { callHandler?: unknown } }).flutter_inappwebview?.callHandler;
    const t0 = Date.now();
    while (!host() && Date.now() - t0 < timeoutMs) await new Promise((r) => setTimeout(r, 100));
    if (!host()) return null;
    const bridge = await Promise.race([
      waitForEvenAppBridge().catch(() => null),
      new Promise<null>((r) => setTimeout(() => r(null), timeoutMs)),
    ]);
    return bridge ? new EvenDisplay(bridge) : null;
  }

  onInput(cb: (input: Input) => void) {
    this.inputCb = cb;
  }

  private queue: Promise<void> = Promise.resolve();
  private latest: Screen | null = null;

  /**
   * Lens updates run one at a time (polls, flashes and screen changes overlap). A bridge
   * call that fails or never answers must not freeze the lens: seen in the simulator, the
   * "Writing your summary..." screen stayed up after the follow-up was ready. On failure the
   * next draw rebuilds the whole page, and the newest screen is retried after a second.
   */
  show(screen: Screen): Promise<void> {
    this.latest = screen;
    const run = this.queue.then(() => this.draw(screen));
    this.queue = run;
    return run;
  }

  private async draw(screen: Screen) {
    try {
      await withTimeout(this.paint(screen), DRAW_TIMEOUT_MS);
    } catch (e) {
      console.warn('[closer] lens update failed, redrawing', e);
      this.layout = null; // force a full rebuild next time
      this.last = null;
      setTimeout(() => {
        if (this.latest === screen) void this.show(screen);
      }, 1000);
    }
  }

  private async paint(screen: Screen) {
    const kind = screen.list ? 'list' : 'text';
    if (!this.started || kind !== this.layout || (kind === 'list' && JSON.stringify(screen.list) !== JSON.stringify(this.last?.list))) {
      await this.rebuild(screen, kind);
    } else {
      // Same layout: only push the text that changed (cheaper over Bluetooth).
      const prev = this.last!;
      if (screen.header !== prev.header) await this.update(ID.header, 'header', screen.header);
      if (kind === 'text' && screen.body !== prev.body) await this.update(ID.body, 'body', screen.body || '');
      if (screen.footer !== prev.footer) await this.update(ID.footer, 'footer', screen.footer);
    }
    this.last = screen;
  }

  private async update(id: number, name: string, content: string) {
    await this.bridge.textContainerUpgrade({ containerID: id, containerName: name, content: clip(content) } as never);
  }

  private async rebuild(screen: Screen, kind: 'text' | 'list') {
    const textObject: TextContainerProperty[] = [
      text(ID.header, 'header', HEADER, screen.header, false, 2, 1),
      text(ID.footer, 'footer', FOOTER, screen.footer, false, 2, 3),
    ];
    const listObject: ListContainerProperty[] = [];
    if (kind === 'text') {
      textObject.splice(1, 0, text(ID.body, 'body', BODY, screen.body || '', true, 4, 2));
    } else {
      const items = (screen.list || []).slice(0, 20).map((s) => clip(s, 60));
      listObject.push({
        xPosition: BODY.x,
        yPosition: BODY.y,
        width: BODY.w,
        height: BODY.h,
        containerID: ID.list,
        containerName: 'list',
        isEventCapture: 1,
        zOrderIndex: 2,
        itemContainer: { itemCount: items.length, itemName: items, isItemSelectBorderEn: 1 },
      } as ListContainerProperty);
    }
    const payload = { containerTotalNum: textObject.length + listObject.length, textObject, listObject } as never;
    if (!this.started) {
      const res = await this.bridge.createStartUpPageContainer(payload);
      if (res !== StartUpPageCreateResult.success) console.warn('[closer] startup page failed', res);
      this.started = true;
    } else {
      await this.bridge.rebuildPageContainer(payload);
    }
    this.layout = kind;
  }

  private handle(e: EvenHubEvent) {
    if (e.audioEvent) {
      if (this.micOn && this.micCb) {
        const role = String(e.audioEvent.speakerRole || 'unknown') as MicRole;
        this.micCb(e.audioEvent.audioPcm, role === 'self' || role === 'other' ? role : 'unknown');
      }
      return;
    }
    if (!this.inputCb) return;
    const src = e.listEvent || e.textEvent || e.sysEvent;
    if (!src) return;
    // Click is enum 0, which the host may omit, so a missing type means click.
    const type = (src as { eventType?: OsEventTypeList }).eventType ?? OsEventTypeList.CLICK_EVENT;
    switch (type) {
      case OsEventTypeList.CLICK_EVENT:
        this.inputCb({ kind: 'click', index: e.listEvent?.currentSelectItemIndex });
        break;
      case OsEventTypeList.DOUBLE_CLICK_EVENT:
        this.inputCb({ kind: 'double' });
        break;
      case OsEventTypeList.SCROLL_TOP_EVENT:
        this.inputCb({ kind: 'up' });
        break;
      case OsEventTypeList.SCROLL_BOTTOM_EVENT:
        this.inputCb({ kind: 'down' });
        break;
      case OsEventTypeList.LONG_PRESS_EVENT:
        this.inputCb({ kind: 'longPress' });
        break;
    }
  }

  async startMic(onPcm: (pcm: Uint8Array, role: MicRole) => void) {
    this.micCb = onPcm;
    this.micOn = true;
    return this.bridge.audioControl(true, AudioInputSource.Glasses);
  }

  async stopMic() {
    this.micOn = false;
    this.micCb = null;
    await this.bridge.audioControl(false);
  }
}

// ---------------------------------------------------------------------------
// Browser preview: draws the lens in the page, keyboard as touchpad, no mic.
// Lets you work on screens in any browser. Use the prep page to type lines.
// ---------------------------------------------------------------------------

export class WebPreviewDisplay implements Display {
  readonly name = 'web-preview';
  private el = document.getElementById('lens')!;
  private sel = 0;
  private screen: Screen | null = null;
  private inputCb: ((i: Input) => void) | null = null;

  constructor() {
    this.el.classList.add('on');
    document.getElementById('keys')?.classList.add('on');
    window.addEventListener('keydown', (ev) => {
      if (!this.inputCb) return;
      if (ev.key === 'Enter' && ev.shiftKey) this.inputCb({ kind: 'double' });
      else if (ev.key === 'Enter') this.inputCb({ kind: 'click', index: this.sel });
      else if (ev.key === 'ArrowUp') this.scroll(-1);
      else if (ev.key === 'ArrowDown') this.scroll(1);
      else return;
      ev.preventDefault();
    });
  }

  private scroll(d: number) {
    if (this.screen?.list) {
      this.sel = Math.max(0, Math.min(this.screen.list.length - 1, this.sel + d));
      this.render();
    } else {
      this.inputCb?.({ kind: d < 0 ? 'up' : 'down' });
    }
  }

  onInput(cb: (input: Input) => void) {
    this.inputCb = cb;
  }

  async show(screen: Screen) {
    if (JSON.stringify(screen.list) !== JSON.stringify(this.screen?.list)) this.sel = 0;
    this.screen = screen;
    this.render();
  }

  private render() {
    const s = this.screen;
    if (!s) return;
    const box = (b: typeof HEADER, html: string, cls = '', op = 1) =>
      `<div class="box ${cls}" style="left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px;opacity:${op}">${html}</div>`;
    const esc = (t: string) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
    const body = s.list
      ? box(BODY, s.list.map((it, i) => `<div class="item ${i === this.sel ? 'sel' : ''}">${esc(it)}</div>`).join(''), 'list')
      : box(BODY, esc(s.body || ''));
    this.el.innerHTML = box(HEADER, esc(s.header), '', 0.6) + body + box(FOOTER, esc(s.footer), '', 0.6);
  }

  async startMic() {
    return false;
  }

  async stopMic() {}
}
