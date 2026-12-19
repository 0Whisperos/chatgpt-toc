import { captureAnchor, collectMessages, findPrompt, messageElements, restoreAnchor, viewportTop, type Anchor, type Surface } from './dom';
import { virtualOffset } from './layout';
import { routeToMessage, seekLocal, seekMeasured, LANDING_PX, TOLERANCE_PX } from './seek';
import type { ConversationIndex, MessageRef } from './types';

export interface NavigationHooks {
  surface(): Surface | null;
  index(): ConversationIndex;
  refresh(direction?: 'up' | 'down'): void;
  busy(value: boolean): void;
  status(message?: string, retry?: boolean): void;
  selected(id: string): void;
  scanned(messages: MessageRef[], complete: boolean): void;
  host: HTMLElement;
}

interface Job {
  controller: AbortController;
  surface: Surface;
  anchor: Anchor | null;
  deadline: number;
  kind: 'jump' | 'scan';
  path: string;
  native: boolean;
  landed: boolean;
  extend(ms: number): void;
  reason?: 'user' | 'route' | 'cancel' | 'timeout' | 'replace';
  cleanup(): void;
}

export class Navigation {
  private job: Job | null = null;
  private retryId: string | null = null;
  constructor(private hooks: NavigationHooks, private timeoutMs = 60_000, private settleMs = 60) {}
  get running(): boolean { return !!this.job && !this.job.landed; }
  get routing(): boolean { return !!this.job?.native; }
  get scanning(): boolean { return this.job?.kind === 'scan'; }

  cancel(reason: Job['reason'] = 'cancel'): void {
    const job = this.job;
    if (reason === 'route') this.retryId = null;
    if (!job) return;
    job.reason = reason;
    job.controller.abort();
    job.cleanup();
    this.job = null;
    this.hooks.busy(false);
    if (reason === 'route' || reason === 'replace' || job.landed) return;
    if (job.anchor && reason !== 'user') restoreAnchor(job.surface, job.anchor);
    this.hooks.refresh();
    const timeoutMessage = job.kind === 'jump' ? '定位超时，已停止自动滚动，可重试' : '操作超时，已保留目录；可重试或扫描历史';
    this.hooks.status(reason === 'timeout' ? timeoutMessage : '已取消，已保留收集到的目录', !!this.retryId);
  }

  retry(): void { if (this.retryId) void this.jump(this.retryId); }

  private begin(kind: Job['kind']): Job | null {
    this.cancel('replace');
    const surface = this.hooks.surface();
    if (!surface) { this.hooks.status('尚未找到当前对话，请等待消息加载'); return null; }
    const controller = new AbortController();
    const duration = kind === 'jump' ? Math.min(5000, this.timeoutMs) : this.timeoutMs;
    const job: Job = {
      controller, surface, kind, anchor: kind === 'scan' ? captureAnchor(surface) : null, deadline: Date.now() + duration,
      native: false, landed: false, path: location.pathname,
      extend: ms => {
        job.deadline = Date.now() + Math.min(ms, this.timeoutMs);
        clearTimeout(timer);
        timer = window.setTimeout(() => { if (this.job === job) this.cancel('timeout'); }, Math.min(ms, this.timeoutMs));
      },
      cleanup: () => {},
    };
    const cancelInput = (event: Event) => {
      if (event instanceof KeyboardEvent && event.key === 'Escape') { this.cancel('cancel'); return; }
      if (event.composedPath().includes(this.hooks.host)) return;
      if (event instanceof KeyboardEvent && !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) return;
      if (event instanceof PointerEvent && kind === 'scan') {
        const rect = surface.scroller.getBoundingClientRect();
        if (event.clientX < rect.right - 22 || event.clientY < rect.top || event.clientY > rect.bottom) return;
      }
      this.cancel('user');
    };
    for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown']) {
      window.addEventListener(type, cancelInput, { capture: true, passive: true });
    }
    let timer = 0;
    job.extend(duration);
    job.cleanup = () => {
      window.clearTimeout(timer);
      for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown']) window.removeEventListener(type, cancelInput, true);
    };
    this.job = job;
    this.hooks.busy(true);
    return job;
  }

  private live(job: Job): boolean {
    if (job.controller.signal.aborted || this.job !== job) return false;
    const current = this.hooks.surface();
    if (location.pathname !== job.path) { this.cancel('route'); return false; }
    // SPA message routing can replace the scroll container without changing the conversation.
    if (job.native && current) job.surface = current;
    if (!job.native && (!job.surface.root.isConnected || current?.root !== job.surface.root || current.scroller !== job.surface.scroller)) {
      this.cancel('route');
      return false;
    }
    if (Date.now() >= job.deadline) { this.cancel('timeout'); return false; }
    return true;
  }

  private async wait(job: Job, ms = this.settleMs): Promise<boolean> {
    if (!this.live(job)) return false;
    await new Promise<void>(resolve => {
      const done = () => {
        if (ms) clearTimeout(timer); else cancelAnimationFrame(timer);
        job.controller.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = ms ? window.setTimeout(done, ms) : requestAnimationFrame(done);
      job.controller.signal.addEventListener('abort', done, { once: true });
    });
    return this.live(job);
  }

  private finish(job: Job): void {
    if (this.job !== job) return;
    job.cleanup();
    this.job = null;
    this.hooks.busy(false);
  }

  private highlight(element: HTMLElement): void {
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      element.animate([{ outline: '2px solid #7781ff', outlineOffset: '5px' }, { outline: '2px solid transparent', outlineOffset: '5px' }], { duration: 1100 });
    }
  }

  // Native navigation owns scrolling while ChatGPT fetches and measures the
  // window. A matching ID in an inert preview is not a successful landing.
  private async waitForRoute(id: string, job: Job): Promise<void> {
    let last: HTMLElement | null = null;
    let stableSince = 0;
    let lastTop = 0;
    let lastScroll = 0;
    let corrected = false;
    while (await this.wait(job, 50)) {
      const surface = this.hooks.surface();
      const target = surface && findPrompt(surface, id);
      if (!target || !surface || target.closest('[aria-busy="true"]')) { last = null; continue; }
      const { scroller } = surface;
      const rect = target.getBoundingClientRect();
      const top = rect.top - viewportTop(scroller);
      const shown = Math.min(top + rect.height, scroller.clientHeight) - Math.max(top, 0);
      if (target !== last || Math.abs(top - lastTop) > 4 || Math.abs(scroller.scrollTop - lastScroll) > 4) {
        stableSince = Date.now();
        last = target;
        lastTop = top;
        lastScroll = scroller.scrollTop;
        continue;
      }
      const stable = Date.now() - stableSince;
      if (top < -6 || shown < Math.min(32, rect.height * .85)) {
        // An expanded answer can displace a real target after the route loads.
        // Correct a stationary, mounted bubble once. Never probe while loading.
        if (!corrected && stable >= 600 && !scroller.querySelector('[aria-busy="true"], [data-loading="true"]')) {
          corrected = true;
          scroller.scrollTo({ top: scroller.scrollTop + top - LANDING_PX, behavior: 'instant' });
          last = null;
        }
      } else if (stable >= 350) {
        this.highlight(target);
        this.hooks.refresh();
        if (!this.live(job)) return;
        this.finish(job);
        this.hooks.selected(id);
        this.hooks.status('已定位到对应提问');
        return;
      }
    }
  }

  private async locate(id: string, job: Job, allowRoute: boolean): Promise<HTMLElement | null> {
    const wait = (ms?: number) => this.wait(job, ms);
    const top = virtualOffset(job.surface.scroller, id);
    if (top !== null) {
      const measured = await seekMeasured(job.surface, id, top, wait);
      if (measured || !this.live(job)) return measured;
    }
    if (allowRoute) {
      job.native = true;
      if (routeToMessage(this.hooks.index(), id)) {
        if (!this.live(job)) return null;
        job.extend(15000);
        this.hooks.status('正在由 ChatGPT 加载目标提问…');
        await this.waitForRoute(id, job);
        return null;
      }
      job.native = false;
    }
    return seekLocal(job.surface, this.hooks.index(), id, wait);
  }

  // Report an aligned prompt promptly. Keep a short, cancellable guard
  // against late answer expansion, including a temporarily unmounted bubble.
  private async align(id: string, job: Job, initial: HTMLElement): Promise<void> {
    const { scroller } = job.surface;
    let request = NaN;
    let repeats = 0;
    let moves = 0;
    let frames = 0;
    let missingSince = 0;
    let guardUntil = 0;
    let lastAligned = NaN;
    let previousBubble: HTMLElement | null = null;
    let target: HTMLElement | null = initial;
    let reacquired = false;
    while (this.live(job)) {
      const now = Date.now();
      if (target) {
        missingSince = 0;
        const rect = target.getBoundingClientRect();
        const offset = rect.top - viewportTop(scroller);
        const top = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, scroller.scrollTop + offset - LANDING_PX));
        const onScreen = rect.height > 0 && offset < scroller.clientHeight && offset + rect.height > 0;
        if (Math.abs(scroller.scrollTop - top) > TOLERANCE_PX) {
          // An unchanged absolute destination after landing means the user or
          // host moved the viewport, not that preceding content grew.
          if (job.landed && Math.abs(lastAligned - top) <= TOLERANCE_PX) {
            this.finish(job);
            this.hooks.refresh();
            return;
          }
          if (Math.abs(request - top) > TOLERANCE_PX) repeats = 0;
          if (repeats >= 2 || moves >= 6) break;
          request = top;
          repeats++;
          moves++;
          frames = 0;
          scroller.scrollTo({ top, behavior: 'instant' });
        } else if (onScreen) {
          if (target !== previousBubble) {
            this.highlight(target);
            previousBubble = target;
            frames = 0;
          }
          if (frames++ === 0) this.hooks.selected(id);
          if (frames >= 2) {
            lastAligned = top;
            if (!job.landed) {
              job.landed = true;
              guardUntil = now + 2200;
              this.hooks.busy(false);
              this.hooks.status('已定位到对应提问');
            }
            if (now >= guardUntil) { this.finish(job); return; }
          }
        } else frames = 0;
      } else {
        frames = 0;
        missingSince ||= now;
        if (!reacquired && now - missingSince > 480 && !messageElements(job.surface).has(id)) {
          reacquired = true;
          target = await this.locate(id, job, false);
          if (target) continue;
          if (!this.live(job)) return;
        }
      }
      if (!frames && job.landed) {
        job.landed = false;
        this.hooks.busy(true);
        this.hooks.status('正在校准提问位置…');
      }
      if (!await this.wait(job, job.landed ? 100 : target ? 0 : 50)) return;
      target = findPrompt(job.surface, id);
    }
    if (this.live(job)) this.fail(job, '页面仍在调整位置，已停止自动滚动，可重试');
  }

  private fail(job: Job, message: string): void {
    if (this.job !== job) return;
    this.finish(job);
    this.hooks.refresh();
    this.hooks.status(message, true);
  }

  async jump(id: string): Promise<void> {
    this.retryId = id;
    const job = this.begin('jump');
    if (!job) return;
    try {
      this.hooks.status('正在定位提问…');
      const target = findPrompt(job.surface, id) ?? await this.locate(id, job, true);
      if (!this.live(job)) return;
      if (target) await this.align(id, job, target);
      else this.fail(job, '未找到目标消息，已停止自动滚动，可重试');
    } catch {
      this.fail(job, '页面结构发生变化，定位未完成，请重试');
    }
  }

  async scan(): Promise<void> {
    this.retryId = null;
    const job = this.begin('scan');
    if (!job?.anchor) return;
    const anchor = job.anchor;
    const surface = job.surface;
    const collected = new Map<string, MessageRef>();
    let explicitStart = false;
    const coordinates = new Map<string, number>();
    const add = () => {
      const before = collected.size;
      for (const m of collectMessages(surface)) {
        if (!collected.size) {
          explicitStart = m.turn.matches('[data-testid="conversation-turn-0"], [data-conversation-start="true"], [data-history-start="true"]');
        }
        collected.set(m.id, { id: m.id, text: m.text, order: m.order, source: m.source });
        coordinates.set(m.id, surface.scroller.scrollTop + m.element.getBoundingClientRect().top - viewportTop(surface.scroller));
      }
      if (collected.size === before) return;
      this.hooks.scanned([...collected.values()], false);
      this.hooks.status(`正在扫描历史消息… 已收集 ${collected.size} 次提问`);
    };
    try {
      // Reach a stable top, allowing time for prepended history to load.
      let topStable = 0;
      let fingerprint = '';
      while (this.live(job) && topStable < 5) {
        surface.scroller.scrollTo({ top: 0, behavior: 'instant' });
        if (!await this.wait(job, Math.max(300, this.settleMs))) return;
        const messages = collectMessages(surface);
        const key = `${messages[0]?.id}:${surface.scroller.scrollHeight}`;
        topStable = surface.scroller.scrollTop <= 1 && key === fingerprint ? topStable + 1 : 0;
        fingerprint = key;
      }
      // Only collect forwards so the insertion order is the conversation order.
      add();
      let bottomStable = 0;
      let previousBottom = '';
      while (this.live(job) && bottomStable < 5) {
        surface.scroller.scrollBy({ top: Math.max(100, surface.scroller.clientHeight * .85), behavior: 'instant' });
        if (!await this.wait(job)) return;
        add();
        const atBottom = surface.scroller.scrollTop + surface.scroller.clientHeight >= surface.scroller.scrollHeight - 2;
        const key = `${surface.scroller.scrollHeight}:${[...collected.keys()].at(-1)}`;
        bottomStable = atBottom && key === previousBottom ? bottomStable + 1 : 0;
        previousBottom = key;
      }
      if (!this.live(job)) return;
      const hasLoader = !!surface.root.querySelector('[aria-busy="true"], [role="progressbar"], [data-loading="true"]');
      // A quiet scroll boundary alone doesn't prove all server history is loaded.
      // Accept an explicit beginning marker or a stable, absolute turn-0 marker.
      const startMarker = explicitStart || surface.root.querySelector('[data-conversation-start="true"], [data-history-start="true"]') !== null;
      const complete = collected.size > 0 && topStable >= 5 && bottomStable >= 5 && !!startMarker && !hasLoader &&
        ![...collected.keys()].some(id => id.startsWith('ephemeral:'));
      const result = [...collected.values()];
      this.hooks.scanned(result, complete);
      // Restore by the original message ID even if its DOM node was unmounted.
      const anchorCoordinate = anchor.id ? coordinates.get(anchor.id) : undefined;
      const restoreTop = anchorCoordinate == null ? anchor.scrollTop : anchorCoordinate - anchor.offset;
      surface.scroller.scrollTo({ top: restoreTop, behavior: 'instant' });
      if (!await this.wait(job)) return;
      restoreAnchor(surface, { ...anchor, scrollTop: restoreTop });
      this.finish(job);
      this.hooks.status(complete ? `已完整扫描 ${collected.size} 次提问，并恢复阅读位置` : `已扫描 ${collected.size} 次提问；无法确认历史起点，目录仍标记为未完整`);
    } catch {
      if (this.job === job) {
        restoreAnchor(surface, anchor);
        this.finish(job);
        this.hooks.status('扫描中断，已保留收集到的目录，可重新扫描');
      }
    }
  }
}
