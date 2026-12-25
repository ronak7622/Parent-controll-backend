import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config/env';
import { cacheService } from '../services/cache.service';
import { User } from '../models/User';

export interface AuthRequest extends Request {
  user?: {
    userId: string;
    sessionId?: string;
    phoneNumber?: string;
    email?: string;
    firebaseUid?: string;
  };
}

export const authenticateJwt = async (req: AuthRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  let token: string | undefined;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.split(' ')[1];
  } else if (typeof req.headers.cookie === 'string') {
    const cookieMatch = req.headers.cookie
      .split(';')
      .map((c) => c.trim())
      .find((c) => c.startsWith('parent_auth_session='));
    if (cookieMatch) {
      try {
        token = decodeURIComponent(cookieMatch.slice('parent_auth_session='.length));
      } catch {
        token = undefined;
      }
    }
  }
  if (!token) {
    return res.status(401).json({ success: false, message: 'Authorization token missing or invalid' });
  }
  try {
    const decoded = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as {
      userId?: string;
      kind?: string;
      sessionId?: string;
      phoneNumber?: string;
      email?: string;
      firebaseUid?: string;
    };
    if (decoded.kind === 'device' || decoded.kind === 'refresh' || !decoded.userId || !decoded.sessionId) {
      return res.status(401).json({ success: false, message: 'Invalid parent authentication token' });
    }
    req.user = { ...decoded, userId: decoded.userId };

    // Single active session enforcement across all platforms (fail-closed via DB fallback if Redis misses)
    let userVerifiedInDb = false;
    if (decoded.sessionId) {
      let activeSessionId: string | null = null;
      try {
        activeSessionId = await cacheService.get<string>(`user_session_${decoded.userId}`);
      } catch (_) {}

      if (activeSessionId === null && decoded.userId) {
        try {
          const dbUser: any = await User.findById(decoded.userId).select('currentSessionId').lean();
          if (!dbUser) {
            await cacheService.set(`user_session_${decoded.userId}`, 'revoked', 86400);
            return res.status(401).json({
              success: false,
              code: 'SESSION_REVOKED',
              sessionRevoked: true,
              isRevoked: true,
              message: 'Your account is no longer active. Please sign in again.',
            });
          }
          userVerifiedInDb = true;
          if (dbUser.currentSessionId) {
            activeSessionId = String(dbUser.currentSessionId);
            await cacheService.set(`user_session_${decoded.userId}`, activeSessionId, 86400);
          } else {
            // Fail closed: tokens carrying a sessionId must match a non-empty active session on DB
            activeSessionId = 'revoked';
          }
          await cacheService.set(`user_exists_${decoded.userId}`, '1', 300);
        } catch (dbErr) {
          console.error('[AUTH-SESSION-CHECK-ERR]', (dbErr as any)?.message);
          return res.status(503).json({
            success: false,
            message: 'Authentication verification temporarily unavailable. Please retry.',
          });
        }
      }

      if (activeSessionId && activeSessionId !== decoded.sessionId) {
        const isRevoked = activeSessionId === 'revoked';
        return res.status(401).json({
          success: false,
          code: 'SESSION_REVOKED',
          sessionRevoked: true,
          isRevoked,
          message: isRevoked
            ? 'Session has been logged out. Please sign in again.'
            : 'Your account was signed in on another device or browser. You have been logged out.',
        });
      }
    }

    // 10M-scale Redis-cached User existence check (5-min TTL -> 0 DB hits for active users)
    if (decoded.userId && !userVerifiedInDb) {
      let cachedExists: string | null = null;
      try {
        const existsKey = `user_exists_${decoded.userId}`;
        cachedExists = await cacheService.get<string>(existsKey);
        if (cachedExists === null) {
          const exists = await User.exists({ _id: decoded.userId });
          if (!exists) {
            await cacheService.set(`user_session_${decoded.userId}`, 'revoked', 86400);
            return res.status(401).json({
              success: false,
              code: 'SESSION_REVOKED',
              sessionRevoked: true,
              isRevoked: true,
              message: 'Your account is no longer active. Please sign in again.',
            });
          }
          await cacheService.set(existsKey, '1', 300);
        }
      } catch (existsErr) {
        console.error('[AUTH-EXISTS-CHECK-ERR]', (existsErr as any)?.message);
        return res.status(503).json({
          success: false,
          message: 'Authentication check temporarily unavailable. Please retry.',
        });
      }
    }

    next();
  } catch (error) {
    return res.status(401).json({ success: false, message: 'Invalid or expired authentication token' });
  }
};

import mongoose from 'mongoose';
import { Device } from '../models/Device';

export interface DeviceAuthRequest extends Request {
  deviceId?: string;
  user?: {
    userId: string;
    phoneNumber: string;
  };
}

export const authenticateDevice = async (req: DeviceAuthRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, message: 'Device authorization token missing' });
  }

  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as { deviceId: string; kind: string };
    if (decoded.kind !== 'device' || !decoded.deviceId) {
      return res.status(401).json({ success: false, message: 'Invalid device authentication token' });
    }

    req.deviceId = decoded.deviceId;

    // Fast Redis-cached paired-device check (allows instant revocation on unpair / deleteAccount)
    const devAuthKey = `dev_auth:${req.deviceId}`;
    let cachedState: string | null = null;
    try {
      cachedState = await cacheService.get<string>(devAuthKey);
    } catch (_) {
      cachedState = null;
    }
    if (cachedState === 'revoked') {
      return res.status(401).json({ success: false, message: 'Device unpaired or token revoked' });
    }
    if (cachedState === null) {
      let pairedExists: any = null;
      try {
        pairedExists = await Device.exists({ deviceId: req.deviceId, isPaired: true });
      } catch (_) {
        return res.status(503).json({ success: false, message: 'Device verification temporarily unavailable' });
      }
      if (!pairedExists) {
        try { await cacheService.set(devAuthKey, 'revoked', 300); } catch (_) {}
        return res.status(401).json({ success: false, message: 'Device unpaired or not found' });
      }
      try { await cacheService.set(devAuthKey, 'active', 120); } catch (_) {}
    }

    const checkTargetId = async (candidate: unknown): Promise<boolean> => {
      if (candidate === undefined || candidate === null || candidate === '') return true;
      if (typeof candidate !== 'string') return false;
      const trimmed = candidate.trim();
      if (!trimmed || trimmed === req.deviceId) return true;
      if (mongoose.isValidObjectId(trimmed)) {
        const dev = await Device.findById(trimmed).select('deviceId').lean();
        if (dev && dev.deviceId === req.deviceId) return true;
      }
      return false;
    };

    // Enforce that header/params/query/body AND array items match req.deviceId (prevent cross-device injection)
    const directCandidates = [
      req.headers['x-device-id'],
      req.params.deviceId,
      req.query.deviceId,
      !Array.isArray(req.body) ? req.body?.deviceId : undefined,
    ];
    for (const c of directCandidates) {
      if (!(await checkTargetId(c))) {
        return res.status(403).json({ success: false, message: 'Device ID mismatch: cannot access another device' });
      }
    }

    const batchArrays: any[] = [];
    if (Array.isArray(req.body)) {
      batchArrays.push(req.body);
    } else if (req.body && typeof req.body === 'object') {
      for (const k of [
        'logs',
        'events',
        'items',
        'trips',
        'drivingTrips',
        'callLogs',
        'contacts',
        'notifications',
        'messages',
        'sessions',
        'captures',
        'keyboardLogs',
        'appSessions',
        'locations',
        'data',
      ]) {
        if (Array.isArray(req.body[k])) batchArrays.push(req.body[k]);
      }
    }
    for (const arr of batchArrays) {
      for (const item of arr) {
        if (item && typeof item === 'object' && item.deviceId && item.deviceId !== req.deviceId) {
          return res.status(403).json({ success: false, message: 'Batch item deviceId mismatch: cannot write for another device' });
        }
      }
    }

    next();
  } catch (error) {
    return res.status(401).json({ success: false, message: 'Invalid or expired device token' });
  }
};

export const optionalAuthenticateJwt = async (req: AuthRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    try {
      const decoded = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as {
        userId?: string;
        sessionId?: string;
        kind?: string;
        phoneNumber?: string;
      };
      if (decoded.kind !== 'device' && decoded.kind !== 'refresh' && decoded.userId) {
        let isValidSession = true;
        if (decoded.sessionId) {
          let activeSessionId: string | null = null;
          try {
            activeSessionId = await cacheService.get<string>(`user_session_${decoded.userId}`);
          } catch (_) {}

          if (activeSessionId === null) {
            try {
              const dbUser: any = await User.findById(decoded.userId).select('currentSessionId').lean();
              if (!dbUser || !dbUser.currentSessionId) {
                isValidSession = false;
              } else {
                activeSessionId = String(dbUser.currentSessionId);
                await cacheService.set(`user_session_${decoded.userId}`, activeSessionId, 86400);
              }
            } catch (_) {
              isValidSession = false;
            }
          }

          if (activeSessionId && activeSessionId !== decoded.sessionId) {
            isValidSession = false;
          }
        }
        if (isValidSession) {
          req.user = { userId: decoded.userId, sessionId: decoded.sessionId, phoneNumber: decoded.phoneNumber };
        } else {
          req.user = undefined;
        }
      }
    } catch (_: any) {
      req.user = undefined;
    }
  }
  next();
};

export const requireAdmin = (req: AuthRequest, res: Response, next: NextFunction) => {
  authenticateJwt(req, res, async () => {
    try {
      const rawAdmins = process.env.ADMIN_EMAILS || '';
      const adminSet = new Set(
        rawAdmins
          .split(',')
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean)
      );

      let email = (req.user?.email || '').trim().toLowerCase();
      if (!email && req.user?.userId) {
        const dbUser: any = await User.findById(req.user.userId).select('email').lean();
        email = String(dbUser?.email || '').trim().toLowerCase();
      }

      if (!email || !adminSet.has(email)) {
        return res.status(403).json({ success: false, message: 'Forbidden: Admin access required' });
      }

      return next();
    } catch (err: any) {
      return res.status(500).json({ success: false, message: 'Admin authorization check failed' });
    }
  });
};
