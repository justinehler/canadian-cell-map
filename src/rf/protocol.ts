/**
 * Message protocol between the RF client (main thread) and the RF worker.
 * Every request carries a numeric id; the worker answers with exactly one
 * `result` or `error` message for that id.
 */
import type { HeatmapRequest } from './heatmap';
import type { PinAnalysisRequest } from './pinAnalysis';
import type { HeatmapResult, PinAnalysisResult } from './propagation';

export type RfOperation = 'heatmap' | 'pin';

export interface RfPayloads {
  heatmap: HeatmapRequest;
  pin: PinAnalysisRequest;
}

export interface RfResults {
  heatmap: HeatmapResult;
  pin: PinAnalysisResult;
}

export type RfRequestMessage = {
  [Op in RfOperation]: { type: 'request'; id: number; op: Op; payload: RfPayloads[Op] };
}[RfOperation];

export interface RfCancelMessage {
  type: 'cancel';
  id: number;
}

export interface RfConfigureMessage {
  type: 'configure';
  /** Absolute URL of the app's deployment base, so the worker can load data shards. */
  dataBaseUrl?: string;
}

export type RfClientMessage = RfRequestMessage | RfCancelMessage | RfConfigureMessage;

export type RfResultMessage = {
  [Op in RfOperation]: { type: 'result'; id: number; op: Op; result: RfResults[Op] };
}[RfOperation];

export interface RfErrorMessage {
  type: 'error';
  id: number;
  /** True when the request was cancelled or superseded rather than failing. */
  cancelled: boolean;
  message: string;
}

export type RfWorkerMessage = RfResultMessage | RfErrorMessage;
