import rateLimit from 'express-rate-limit';
import { config } from '../config.js';
import { visitorKey } from '../utils/visitorKey.js';

export const publicRateLimiter = rateLimit({
  windowMs: config.rateLimitWindowMs,
  max: config.rateLimitMax,
  keyGenerator: req => visitorKey(req.ip),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
});

export const requestRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyGenerator: req => visitorKey(req.ip),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many analysis requests, please try again later.' },
});
