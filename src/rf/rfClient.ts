/**
 * Promise-based client for the RF worker.
 *
 *   const heatmap = await computeTowerHeatmap({ site, mode: 'rsrp' });
 *   const pin = await analyzePinLocation({ lat, lng, carriers: ['bell'] });
 *
 * The latest request of each kind wins: starting a new heatmap cancels the
 * one still running, and its promise rejects with an `RfCancelledError`
 * (`isRfCancelled(error)` is true). Dragging a pin or clicking through
 * towers therefore never queues stale work.
 *
 * If module workers are unavailable, or the worker fails to start, the same
 * engine runs on the calling thread.
 */
import { absoluteAppBaseUrl } from '../data/shardStore';
import type { SiteRecord } from '../types/tower';
import { RfCancelledError, isRfCancelled } from './engine';
import type { HeatmapRequest } from './heatmap';
import type { PinAnalysisRequest } from './pinAnalysis';
import type { HeatmapResult, PinAnalysisResult } from './propagation';
import type {
  RfClientMessage,
  RfOperation,
  RfPayloads,
  RfRequestMessage,
  RfResults,
  RfWorkerMessage,
} from './protocol';
import type { TerrainSource } from './terrain';

export { RfCancelledError, isRfCancelled };
export type { HeatmapRequest, PinAnalysisRequest, HeatmapResult, PinAnalysisResult };

/** The slice of the Worker interface the client uses. */
export interface RfWorkerLike {
  postMessage(message: RfClientMessage): void;
  onmessage: ((event: { data: RfWorkerMessage }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  terminate(): void;
}

export interface RfClientOptions {
  /** Set false to always run the engine on the calling thread. */
  useWorker?: boolean;
  /** Custom worker factory. Returning null falls back to the calling thread. */
  createWorker?: () => RfWorkerLike | null;
  /** Absolute deployment base handed to the worker for loading data shards. */
  dataBaseUrl?: string;
  /** Elevation source for in-thread operation. */
  terrain?: TerrainSource;
  /** Site loader for in-thread pin requests that carry no sites. */
  loadSitesNear?: (lat: number, lng: number, radiusKm: number) => Promise<SiteRecord[]>;
}

export interface RfCallOptions {
  /** Cancels the request when aborted. */
  signal?: AbortSignal;
}

interface Transport {
  kind: 'worker' | 'inline';
  post(message: RfClientMessage): void;
  dispose(): void;
}

interface Pending {
  message: RfRequestMessage;
  resolve: (value: never) => void;
  reject: (reason: unknown) => void;
  cleanup: () => void;
}

function defaultWorkerFactory(): RfWorkerLike | null {
  if (typeof Worker === 'undefined') return null;
  return new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }) as unknown as RfWorkerLike;
}

export class RfClient {
  private readonly options: RfClientOptions;
  private transport: Promise<Transport> | null = null;
  private readonly pending = new Map<number, Pending>();
  private readonly active: Record<RfOperation, number | null> = { heatmap: null, pin: null };
  private sequence = 0;
  private disposed = false;

  constructor(options: RfClientOptions = {}) {
    this.options = options;
  }

  /** Coverage raster for one site. Supersedes any heatmap still running. */
  computeTowerHeatmap(request: HeatmapRequest, options: RfCallOptions = {}): Promise<HeatmapResult> {
    return this.call('heatmap', request, options);
  }

  /** Serving-sector analysis for a point. Supersedes any pin analysis still running. */
  analyzePinLocation(request: PinAnalysisRequest, options: RfCallOptions = {}): Promise<PinAnalysisResult> {
    return this.call('pin', request, options);
  }

  /** Cancel the heatmap in progress, if any. Its promise rejects with `RfCancelledError`. */
  cancelHeatmap(): void {
    this.cancelActive('heatmap');
  }

  /** Cancel the pin analysis in progress, if any. */
  cancelPinAnalysis(): void {
    this.cancelActive('pin');
  }

  cancelAll(): void {
    this.cancelActive('heatmap');
    this.cancelActive('pin');
  }

  /** Whether requests run in a worker or on the calling thread; null before the first request. */
  async transportKind(): Promise<'worker' | 'inline' | null> {
    return this.transport ? (await this.transport).kind : null;
  }

  /** Stop the worker and reject everything outstanding. The client cannot be used afterwards. */
  dispose(): void {
    this.disposed = true;
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(new RfCancelledError('RF client was disposed'));
    }
    this.active.heatmap = null;
    this.active.pin = null;
    const transport = this.transport;
    this.transport = null;
    void transport?.then((t) => t.dispose());
  }

  private call<Op extends RfOperation>(op: Op, payload: RfPayloads[Op], options: RfCallOptions): Promise<RfResults[Op]> {
    if (this.disposed) return Promise.reject(new Error('RF client has been disposed'));
    if (options.signal?.aborted) return Promise.reject(new RfCancelledError());

    // Latest wins.
    this.cancelActive(op);

    const id = ++this.sequence;
    const message = { type: 'request', id, op, payload } as RfRequestMessage;
    return new Promise<RfResults[Op]>((resolve, reject) => {
      const onAbort = (): void => this.cancel(id);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        message,
        resolve: resolve as (value: never) => void,
        reject,
        cleanup: () => options.signal?.removeEventListener('abort', onAbort),
      });
      this.active[op] = id;
      this.getTransport().then(
        (transport) => {
          if (this.pending.has(id)) transport.post(message);
        },
        (error) => this.settle(id, (entry) => entry.reject(error)),
      );
    });
  }

  private settle(id: number, finish: (entry: Pending) => void): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (this.active[entry.message.op] === id) this.active[entry.message.op] = null;
    entry.cleanup();
    finish(entry);
  }

  private cancelActive(op: RfOperation): void {
    const id = this.active[op];
    if (id !== null) this.cancel(id);
  }

  private cancel(id: number): void {
    if (!this.pending.has(id)) return;
    this.settle(id, (entry) => entry.reject(new RfCancelledError()));
    void this.transport?.then((t) => t.post({ type: 'cancel', id })).catch(() => undefined);
  }

  private handleMessage(message: RfWorkerMessage): void {
    if (message.type === 'result') {
      this.settle(message.id, (entry) => entry.resolve(message.result as never));
    } else {
      this.settle(message.id, (entry) =>
        entry.reject(message.cancelled ? new RfCancelledError() : new Error(message.message)),
      );
    }
  }

  private getTransport(): Promise<Transport> {
    if (!this.transport) this.transport = this.createTransport();
    return this.transport;
  }

  private async createTransport(): Promise<Transport> {
    if (this.options.useWorker !== false) {
      let worker: RfWorkerLike | null = null;
      try {
        worker = (this.options.createWorker ?? defaultWorkerFactory)();
      } catch {
        worker = null;
      }
      if (worker) return this.bindWorker(worker);
    }
    return this.createInlineTransport();
  }

  private bindWorker(worker: RfWorkerLike): Transport {
    const transport: Transport = {
      kind: 'worker',
      post: (message) => worker.postMessage(message),
      dispose: () => {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
      },
    };
    worker.onmessage = (event) => this.handleMessage(event.data);
    worker.onerror = () => {
      // The worker could not start or crashed: continue on this thread and replay what was in flight.
      transport.dispose();
      if (this.disposed) return;
      const inline = this.createInlineTransport();
      this.transport = inline;
      void inline.then(
        (t) => {
          for (const entry of this.pending.values()) t.post(entry.message);
        },
        (error) => {
          for (const id of [...this.pending.keys()]) this.settle(id, (entry) => entry.reject(error));
        },
      );
    };
    let dataBaseUrl = this.options.dataBaseUrl;
    if (dataBaseUrl === undefined) {
      try {
        dataBaseUrl = absoluteAppBaseUrl();
      } catch {
        dataBaseUrl = undefined;
      }
    }
    worker.postMessage({ type: 'configure', dataBaseUrl });
    return transport;
  }

  private async createInlineTransport(): Promise<Transport> {
    // Loaded on demand so the engine stays out of the main bundle when the worker is in use.
    const { createRfMessageHandler } = await import('./workerHandler');
    let alive = true;
    const handle = createRfMessageHandler({
      terrain: this.options.terrain,
      loadSitesNear: this.options.loadSitesNear,
      post: (message) => {
        // Deliver asynchronously, as a worker would.
        queueMicrotask(() => {
          if (alive) this.handleMessage(message);
        });
      },
    });
    return {
      kind: 'inline',
      post: handle,
      dispose: () => {
        alive = false;
      },
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Default client                                                             */
/* -------------------------------------------------------------------------- */

let defaultClient: RfClient | null = null;

/** The app-wide client; the worker starts on the first request. */
export function getRfClient(): RfClient {
  if (!defaultClient) defaultClient = new RfClient();
  return defaultClient;
}

/** Coverage raster for one site. The latest call wins; superseded calls reject with `RfCancelledError`. */
export function computeTowerHeatmap(request: HeatmapRequest, options?: RfCallOptions): Promise<HeatmapResult> {
  return getRfClient().computeTowerHeatmap(request, options);
}

/** Serving-sector analysis for a point. The latest call wins; superseded calls reject with `RfCancelledError`. */
export function analyzePinLocation(request: PinAnalysisRequest, options?: RfCallOptions): Promise<PinAnalysisResult> {
  return getRfClient().analyzePinLocation(request, options);
}

export function cancelHeatmap(): void {
  defaultClient?.cancelHeatmap();
}

export function cancelPinAnalysis(): void {
  defaultClient?.cancelPinAnalysis();
}

/** Terminate the default client's worker (e.g. on hot-module disposal). */
export function disposeRfClient(): void {
  defaultClient?.dispose();
  defaultClient = null;
}
