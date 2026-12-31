/** An error whose code and message are safe to show to the client. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const notFound = (what = 'item') => new ApiError(404, 'not_found', `That ${what} was not found.`);
