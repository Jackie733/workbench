export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(message: string, code: string, status = 500, details?: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export class ApiClientError extends ApiError {
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message, code, 500, details);
    this.name = "ApiClientError";
  }
}
