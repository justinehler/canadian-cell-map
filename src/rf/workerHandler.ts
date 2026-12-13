/**
 * Transport-independent request handler for the RF engine. The Web Worker
 * wires it to `postMessage`; the client can also run it in-thread when
 * workers are unavailable, and tests drive it directly.
 *
 * Cancellation is "latest wins" per operation: a new heatmap request
 * supersedes any heatmap still running, and likewise for pin analysis.
 */
import type { SiteRecord } from '../types/tower';
import { ShardStore, getShardStore } from '../data/shardStore';
import { type EngineDeps, isRfCancelled, yieldToEventLoop } from './engine';
import { computeTowerHeatmap } from './heatmap';
import { analyzePinLocation } from './pinAnalysis';
import type { RfClientMessage, RfOperation, RfRequestMessage, RfWorkerMessage } from './protocol';
import { type TerrainSource, getTerrainStore } from './terrain';

export interface RfHandlerOptions {
  /** Deliver a message to the client. `transfer` lists buffers that may be moved rather than copied. */
  post: (message: RfWorkerMessage, transfer?: Transferable[]) => void;
  /** Elevation source (defaults to the shared AWS Terrarium store). */
  terrain?: TerrainSource;
  /** Site loader for pin requests that carry no sites (defaults to the shard store). */
  loadSitesNear?: (lat: number, lng: number, radiusKm: number) => Promise<SiteRecord[]>;
  /** Yield between computation stages so cancel messages can arrive. */
  yieldToEventLoop?: () => Promise<void>;
}

export type RfMessageHandler = (message: RfClientMessage) => void;

export function createRfMessageHandler(options: RfHandlerOptions): RfMessageHandler {
  const cancelled = new Set<number>();
  const latest: Record<RfOperation, number> = { heatmap: -1, pin: -1 };
  let shardStore: ShardStore | null = null;

  const loadSitesNear =
    options.loadSitesNear ??
    ((lat: number, lng: number, radiusKm: number) => (shardStore ?? getShardStore()).loadSitesNear(lat, lng, radiusKm));

  async function run(message: RfRequestMessage): Promise<void> {
    const { id, op } = message;
    latest[op] = id;
    const isCancelled = (): boolean => cancelled.has(id) || latest[op] !== id;
    const deps: EngineDeps = {
      terrain: options.terrain ?? getTerrainStore(),
      isCancelled,
      yieldToEventLoop: options.yieldToEventLoop ?? yieldToEventLoop,
    };
    try {
      if (message.op === 'heatmap') {
        const result = await computeTowerHeatmap(message.payload, deps);
        if (isCancelled()) throw new Error('superseded');
        options.post({ type: 'result', id, op: 'heatmap', result }, [result.rgba.buffer]);
      } else {
        const result = await analyzePinLocation(message.payload, { ...deps, loadSitesNear });
        if (isCancelled()) throw new Error('superseded');
        options.post({ type: 'result', id, op: 'pin', result });
      }
    } catch (error) {
      const wasCancelled = isCancelled() || isRfCancelled(error);
      options.post({
        type: 'error',
        id,
        cancelled: wasCancelled,
        message: wasCancelled ? 'cancelled' : error instanceof Error ? error.message : String(error),
      });
    } finally {
      cancelled.delete(id);
    }
  }

  return (message) => {
    switch (message.type) {
      case 'configure':
        if (message.dataBaseUrl) shardStore = new ShardStore({ baseUrl: message.dataBaseUrl });
        break;
      case 'cancel':
        cancelled.add(message.id);
        // Ids only grow, so anything far behind the newest request can never run again.
        if (cancelled.size > 256) {
          const newest = Math.max(latest.heatmap, latest.pin);
          for (const id of cancelled) if (id < newest - 256) cancelled.delete(id);
        }
        break;
      case 'request':
        void run(message);
        break;
    }
  };
}
