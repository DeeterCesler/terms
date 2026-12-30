import type { Request, Response, NextFunction } from 'express';

export function errorHandler(
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  // Express marks a request it could not read (broken JSON, a stray % in the
  // address) with a 4xx status. That is the caller's mistake, not a fault here.
  const status = (err as { status?: unknown }).status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ error: 'Bad request' });
    return;
  }
  console.error('[error]', err.message, err.stack);
  res.status(500).json({ error: 'Internal server error' });
}
