export class AdapterInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdapterInputError';
  }
}

export interface AdapterErrorReport {
  status: 'ERROR';
  code: 'INVALID_ARGUMENT' | 'OPERATION_FAILED';
  message: string;
}

export function toAdapterErrorReport(error: unknown): AdapterErrorReport {
  return {
    status: 'ERROR',
    code: error instanceof AdapterInputError ? 'INVALID_ARGUMENT' : 'OPERATION_FAILED',
    message: error instanceof Error ? error.message : String(error),
  };
}
