/**
 * Application error taxonomy mapped to the CLI exit codes from PLAN.md §13.1:
 * 0 success, 2 invalid input, 3 incomplete data, 4 provider blocked,
 * 5 internal failure.
 */
export type ErrorCode =
  'invalid_input' | 'not_found' | 'incomplete_data' | 'provider_blocked' | 'internal';

const EXIT_CODES: Record<ErrorCode, number> = {
  invalid_input: 2,
  not_found: 2,
  incomplete_data: 3,
  provider_blocked: 4,
  internal: 5,
};

export class AppError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AppError';
    this.code = code;
  }

  get exitCode(): number {
    return EXIT_CODES[this.code];
  }
}

export function invalidInput(message: string): AppError {
  return new AppError('invalid_input', message);
}

export function notFound(message: string): AppError {
  return new AppError('not_found', message);
}

export function incompleteData(message: string): AppError {
  return new AppError('incomplete_data', message);
}

export function providerBlocked(message: string): AppError {
  return new AppError('provider_blocked', message);
}

export function internalError(message: string, options?: { cause?: unknown }): AppError {
  return new AppError('internal', message, options);
}
