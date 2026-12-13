/**
 * Shared plumbing for the long-running RF computations: the dependencies
 * they receive (terrain, clock, cancellation) and the error they throw when
 * a newer request supersedes them.
 */
import type { TerrainSource } from './terrain';

/** Thrown, and used to reject client promises, when a request is cancelled or superseded. */
export class RfCancelledError extends Error {
  constructor(message = 'RF request was cancelled') {
    super(message);
    // AbortError is the conventional name, so generic abort handling also recognises it.
    this.name = 'AbortError';
  }
}

/** True for the rejection of a cancelled or superseded RF request. */
export function isRfCancelled(error: unknown): boolean {
  return error instanceof RfCancelledError || (error instanceof Error && error.name === 'AbortError');
}

export interface EngineDeps {
  terrain: TerrainSource;
  /** Polled between stages; returning true aborts the computation. */
  isCancelled?: () => boolean;
  /** Lets queued messages (such as a cancel) be delivered during a long synchronous stage. */
  yieldToEventLoop?: () => Promise<void>;
  /** Monotonic clock in milliseconds. */
  now?: () => number;
}

export function throwIfCancelled(deps: EngineDeps): void {
  if (deps.isCancelled?.()) throw new RfCancelledError();
}

export function engineNow(deps: EngineDeps): number {
  if (deps.now) return deps.now();
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

let channel: MessageChannel | null = null;
const waiters: Array<() => void> = [];

/**
 * Resolve after pending macrotasks (including incoming worker messages) have
 * had a turn. A MessageChannel round-trip avoids the 4 ms clamp on nested
 * timers.
 */
export function yieldToEventLoop(): Promise<void> {
  if (typeof MessageChannel === 'undefined') {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (!channel) {
    channel = new MessageChannel();
    channel.port1.onmessage = () => {
      const next = waiters.shift();
      if (next) next();
      // Let Node exit when nothing is waiting.
      if (waiters.length === 0 && channel) {
        channel.port1.close();
        channel.port2.close();
        channel = null;
      }
    };
  }
  const active = channel;
  return new Promise((resolve) => {
    waiters.push(resolve);
    active.port2.postMessage(0);
  });
}
