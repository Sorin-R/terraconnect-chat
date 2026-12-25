export class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public code = "error",
  ) {
    super(message);
  }
}

/** True for a Postgres "duplicate key" error, e.g. two people registering the same email at the same moment. */
export const isUniqueViolation = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === "23505";

/** Text from anything that was thrown. */
export const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export const notFound = (what = "Not found") => new HttpError(404, what, "not_found");
export const forbidden = (what = "Forbidden") => new HttpError(403, what, "forbidden");
export const unauthorized = (what = "Unauthorized") => new HttpError(401, what, "unauthorized");
export const badRequest = (what = "Bad request") => new HttpError(400, what, "bad_request");
export const conflict = (what = "Conflict") => new HttpError(409, what, "conflict");
