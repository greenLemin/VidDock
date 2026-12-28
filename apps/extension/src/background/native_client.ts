import type { HelloData, HostMessage, HostRequest } from '@viddock/shared';
import { NATIVE_HOST_NAME, PROTOCOL_VERSION } from '@viddock/shared';
import type { NativeStatus } from '@viddock/shared';
import type { TaskInfo } from '@viddock/shared';

export type TaskUpdateListener = (task: TaskInfo) => void;
export type StatusUpdateListener = (status: NativeStatus) => void;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type HostRequestBody = DistributiveOmit<HostRequest, 'id'>;

const HANDSHAKE_TIMEOUT_MS = 10_000;

export class NativeClient {
  private port: chrome.runtime.Port | null = null;
  private backoffMs = 1000;
  private readonly MAX_BACKOFF = 30000;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Incremented for every connection attempt so late messages from old ports are ignored. */
  private generation = 0;
  /** Stops automatic reconnects after a protocol mismatch until disconnect()/reinstall. */
  private incompatible = false;
  private handshakePromise: Promise<void> | null = null;
  private pendingRequests = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (reason: unknown) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private status: NativeStatus = { connected: false };
  private taskListeners = new Set<TaskUpdateListener>();
  private statusListeners = new Set<StatusUpdateListener>();

  constructor() {
    this.connect();
  }

  getStatus(): NativeStatus {
    return { ...this.status };
  }

  onTaskUpdate(listener: TaskUpdateListener): () => void {
    this.taskListeners.add(listener);
    return () => this.taskListeners.delete(listener);
  }

  onStatusChange(listener: StatusUpdateListener): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  connect(): void {
    if (this.port || this.incompatible) return;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : 'Connection failed';
      this.status = { connected: false, error: errMsg };
      this.broadcastStatus();
      this.scheduleReconnect();
      return;
    }

    const generation = ++this.generation;
    this.port = port;
    port.onMessage.addListener((msg: HostMessage) => {
      if (!this.isCurrent(generation, port)) return;
      this.handleMessage(msg);
    });
    port.onDisconnect.addListener(() => this.handleDisconnect(generation, port));

    this.performHandshake(generation, port);
  }

  disconnect(): void {
    this.incompatible = false;
    this.backoffMs = 1000;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const port = this.port;
    this.port = null;
    this.generation++;
    this.rejectPending(new Error('Native connection closed'));

    if (port) {
      try {
        port.disconnect();
      } catch {}
    }

    this.status = { connected: false };
    this.broadcastStatus();
  }

  /**
   * Drop any current port and retry immediately, clearing the protocol-mismatch latch and backoff.
   * The watchdog alarm calls this so an updated companion host is picked up without a browser restart.
   */
  reconnectNow(): void {
    this.incompatible = false;
    this.backoffMs = 1000;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const port = this.port;
    this.port = null;
    this.generation++;
    this.rejectPending(new Error('Reconnecting to native companion'));

    if (port) {
      try {
        port.disconnect();
      } catch {}
    }

    this.status = { connected: false };
    this.broadcastStatus();
    this.connect();
  }

  private isCurrent(generation: number, port: chrome.runtime.Port): boolean {
    return this.generation === generation && this.port === port;
  }

  private performHandshake(generation: number, port: chrome.runtime.Port): void {
    const promise = this.sendRequest<HelloData>({ type: 'hello' }, HANDSHAKE_TIMEOUT_MS)
      .then((hello) => {
        if (!this.isCurrent(generation, port)) return;

        if (hello.protocol !== PROTOCOL_VERSION) {
          const hostVersion = typeof hello.protocol === 'number' ? `v${hello.protocol}` : 'unknown';
          this.incompatible = true;
          this.failConnection(
            generation,
            port,
            `Companion host protocol ${hostVersion} incompatible (need v${PROTOCOL_VERSION}). Reinstall/update the companion host.`,
          );
          return;
        }

        this.status = {
          connected: true,
          protocol: hello.protocol,
          version: hello.version,
          node: hello.node,
          ffmpeg: hello.ffmpeg,
          ffprobe: hello.ffprobe,
          platform: hello.platform,
          defaultOutputDir: hello.defaultOutputDir,
        };
        this.backoffMs = 1000;
        this.broadcastStatus();
      })
      .catch((err: unknown) => {
        if (!this.isCurrent(generation, port)) return;
        const errMsg = err instanceof Error ? err.message : 'Handshake failed';
        this.failConnection(generation, port, errMsg);
        this.scheduleReconnect();
      })
      .finally(() => {
        if (this.handshakePromise === promise) {
          this.handshakePromise = null;
        }
      });
    this.handshakePromise = promise;
  }

  /**
   * Run on-demand companion diagnostics. Reconnects (clearing any latched protocol mismatch) only
   * when disconnected or incompatible; preserves an active compatible port so running downloads
   * are never interrupted. Refreshes cached NativeStatus from the diagnostic response.
   */
  async runDiagnostics<T = HelloData & { tasks?: number }>(): Promise<T> {
    if (!this.port || this.incompatible) {
      this.reconnectNow();
    }
    if (this.handshakePromise) {
      await this.handshakePromise;
    }
    if (!this.port || !this.status.connected) {
      throw new Error(this.status.error || 'Native companion not connected');
    }

    const generation = this.generation;
    const port = this.port;
    const diag = await this.sendRequest<HelloData & Record<string, unknown>>({ type: 'diagnostics' });
    if (this.isCurrent(generation, port) && diag && typeof diag === 'object') {
      this.status = {
        ...this.status,
        connected: true,
        protocol: typeof diag.protocol === 'number' ? diag.protocol : this.status.protocol,
        version: typeof diag.version === 'string' ? diag.version : this.status.version,
        node: typeof diag.node === 'string' ? diag.node : this.status.node,
        ffmpeg: typeof diag.ffmpeg === 'string' ? diag.ffmpeg : undefined,
        ffprobe: typeof diag.ffprobe === 'string' ? diag.ffprobe : undefined,
        platform: typeof diag.platform === 'string' ? diag.platform : this.status.platform,
        defaultOutputDir:
          typeof diag.defaultOutputDir === 'string' ? diag.defaultOutputDir : this.status.defaultOutputDir,
        error: undefined,
      };
      this.broadcastStatus();
    }
    return diag as T;
  }

  /** Detach a failed port without letting its late messages affect the current client. */
  private failConnection(generation: number, port: chrome.runtime.Port, error: string): void {
    if (!this.isCurrent(generation, port)) return;
    this.port = null;
    this.generation++;
    this.status = { connected: false, error };
    this.rejectPending(new Error(error));
    this.broadcastStatus();
    try {
      port.disconnect();
    } catch {}
  }

  private handleDisconnect(generation: number, port: chrome.runtime.Port): void {
    if (!this.isCurrent(generation, port)) return;

    const lastError = chrome.runtime.lastError?.message || 'Native host disconnected';
    this.port = null;
    this.generation++;
    this.status = { connected: false, error: lastError };
    this.rejectPending(new Error(lastError));
    this.broadcastStatus();
    this.scheduleReconnect();
  }

  private rejectPending(error: Error): void {
    for (const [id, req] of this.pendingRequests.entries()) {
      clearTimeout(req.timer);
      this.pendingRequests.delete(id);
      req.reject(error);
    }
  }

  private scheduleReconnect(): void {
    if (this.incompatible || this.reconnectTimer) return;
    const jitter = 0.8 + Math.random() * 0.4; // 80% to 120%
    const delay = Math.round(this.backoffMs * jitter);
    this.backoffMs = Math.min(this.backoffMs * 1.5, this.MAX_BACKOFF);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private broadcastStatus(): void {
    const current = this.getStatus();
    for (const listener of this.statusListeners) {
      try {
        listener(current);
      } catch {}
    }
  }

  private handleMessage(msg: HostMessage): void {
    if (msg.type === 'reply') {
      const pending = this.pendingRequests.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(msg.id);
        if (msg.ok) {
          pending.resolve(msg.data);
        } else {
          pending.reject(new Error(msg.error));
        }
      }
    } else if (msg.type === 'task.update') {
      for (const listener of this.taskListeners) {
        try {
          listener(msg.task);
        } catch {}
      }
    }
  }

  sendRequest<T = unknown>(req: HostRequestBody, timeoutMs = 15000): Promise<T> {
    if (!this.port) {
      this.connect();
      if (!this.port) {
        return Promise.reject(new Error(this.status.error || 'Native companion not connected'));
      }
    }

    const port = this.port;
    const id = (crypto?.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2)) as string;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Host request timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingRequests.set(id, {
        resolve: (val: unknown) => resolve(val as T),
        reject,
        timer,
      });

      try {
        port.postMessage({ id, ...req });
      } catch (err: unknown) {
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(err);
      }
    });
  }
}

export const nativeClient = new NativeClient();
