/**
 * Dedicated ES-module Web Worker for the RF engine. Created by the client as
 *
 *   new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
 *
 * All logic lives in `workerHandler.ts`; this file only binds it to the
 * worker's message port.
 */
import type { RfClientMessage, RfWorkerMessage } from './protocol';
import { createRfMessageHandler } from './workerHandler';

interface WorkerScope {
  postMessage(message: RfWorkerMessage, transfer: Transferable[]): void;
  onmessage: ((event: MessageEvent<RfClientMessage>) => void) | null;
}

const scope = self as unknown as WorkerScope;

const handle = createRfMessageHandler({
  post: (message, transfer) => scope.postMessage(message, transfer ?? []),
});

scope.onmessage = (event) => handle(event.data);
