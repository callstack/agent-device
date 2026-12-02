import os from 'node:os';

/** Read the current host interfaces at admission time. */
export const currentHostNetworkInterfaces = () => os.networkInterfaces();

export {
  consumeTextLines,
  createTransferPhaseWatchdog,
  isTransferPhaseTimeoutError,
  loadNodeHttpRequester,
  observeClientRequestPhases,
  observeCompletedRequestWrites,
  readNodeHttpRequestBody,
  readNodeHttpResponseBody,
  timingSafeStringEqual,
  TRANSFER_BODY_INACTIVITY_TIMEOUT_MS,
  TRANSFER_CONNECT_TIMEOUT_MS,
  TRANSFER_RESPONSE_HEADER_TIMEOUT_MS,
  type TransferPhaseWatchdog,
  type NodeHttpRequester,
} from './internal/transport.ts';
