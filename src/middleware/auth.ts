import type { RequestHandler } from 'express';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../config/env.js';
import { AppError } from './errorHandler.js';

export const USER_ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

const tokenPayloadSchema = z.object({
  sub: z.string().min(1),
  role: z.enum(USER_ROLES),
  actorId: z.string().min(1),
  email: z.email().optional(),
});

export interface AccessTokenPayload {
  sub: string;
  role: UserRole;
  actorId: string;
  email?: string;
}

export interface AuthUser {
  id: string;
  role: UserRole;
  actorId: string;
  email?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function signAccessToken(
  payload: AccessTokenPayload,
  expiresIn: SignOptions['expiresIn'] = '24h',
): string {
  const claims: AccessTokenPayload = {
    sub: payload.sub,
    role: payload.role,
    actorId: payload.actorId,
    ...(payload.email !== undefined ? { email: payload.email } : {}),
  };

  return jwt.sign(claims, env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn,
  });
}

export function verifyAccessToken(token: string): AuthUser {
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
    const parsed = tokenPayloadSchema.safeParse(decoded);
    if (!parsed.success) {
      throw new AppError(401, 'INVALID_TOKEN', 'Token payload is invalid');
    }

    return {
      id: parsed.data.sub,
      role: parsed.data.role,
      actorId: parsed.data.actorId,
      ...(parsed.data.email !== undefined ? { email: parsed.data.email } : {}),
    };
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    if (err instanceof jwt.TokenExpiredError) {
      throw new AppError(401, 'TOKEN_EXPIRED', 'Authentication token has expired');
    }
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid authentication token');
  }
}

export const authenticate: RequestHandler = (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    next(new AppError(401, 'UNAUTHORIZED', 'Missing or invalid Authorization header'));
    return;
  }

  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    next(new AppError(401, 'UNAUTHORIZED', 'Missing bearer token'));
    return;
  }

  try {
    req.user = verifyAccessToken(token);
    next();
  } catch (err) {
    next(err);
  }
};

/**
 * Authenticates via `Authorization: Bearer <jwt>` or optional `?token=<jwt>` query param
 * (used by native browser EventSource SSE clients that cannot set custom headers).
 */
export const authenticateHeaderOrQuery: RequestHandler = (req, _res, next) => {
  const header = req.headers.authorization;
  let token: string | undefined;

  if (header !== undefined) {
    if (!header.startsWith('Bearer ')) {
      next(new AppError(401, 'UNAUTHORIZED', 'Missing or invalid Authorization header'));
      return;
    }
    token = header.slice('Bearer '.length).trim();
  } else if (typeof req.query.token === 'string') {
    token = req.query.token.trim();
  }

  if (!token) {
    next(new AppError(401, 'UNAUTHORIZED', 'Missing authentication token'));
    return;
  }

  try {
    req.user = verifyAccessToken(token);
    next();
  } catch (err) {
    next(err);
  }
};

export function requireRole(...allowedRoles: UserRole[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      next(
        new AppError(
          403,
          'FORBIDDEN',
          `Role '${req.user.role}' is not authorized to access this resource`,
        ),
      );
      return;
    }

    next();
  };
}
