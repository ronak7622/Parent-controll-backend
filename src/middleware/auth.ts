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
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, message: 'Authorization token missing or invalid' });
  }

  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, config.jwtSecret) as {
      userId: string;
      sessionId?: string;
      phoneNumber?: string;
      email?: string;
      firebaseUid?: string;
    };
    req.user = decoded;

    // Single active session enforcement across all platforms (fail-closed via DB fallback if Redis misses)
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
          if (dbUser.currentSessionId) {
            activeSessionId = String(dbUser.currentSessionId);
            await cacheService.set(`user_session_${decoded.userId}`, activeSessionId, 86400);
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
    if (decoded.userId) {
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
    const decoded = jwt.verify(token, config.jwtSecret) as { deviceId: string; kind: string };
    if (decoded.kind !== 'device' || !decoded.deviceId) {
      return res.status(401).json({ success: false, message: 'Invalid device authentication token' });
    }

    req.deviceId = decoded.deviceId;

    // Enforce that deviceId in body/params/query matches req.deviceId (device can only post for itself)
    const targetDeviceId = req.params.deviceId || req.query.deviceId || req.body?.deviceId;
    if (targetDeviceId && targetDeviceId !== req.deviceId) {
      if (mongoose.isValidObjectId(targetDeviceId)) {
        const dev = await Device.findById(targetDeviceId).select('deviceId');
        if (!dev || dev.deviceId !== req.deviceId) {
          return res.status(403).json({ success: false, message: 'Device ID mismatch: cannot access another device' });
        }
      } else {
        return res.status(403).json({ success: false, message: 'Device ID mismatch: cannot access another device' });
      }
    }

    next();
  } catch (error) {
    return res.status(401).json({ success: false, message: 'Invalid or expired device token' });
  }
};

export const optionalAuthenticateJwt = (req: AuthRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    try {
      const decoded = jwt.verify(token, config.jwtSecret) as { userId: string; phoneNumber: string };
      req.user = decoded;
    } catch (_: any) {}
  }
  next();
};

export const requireAdmin = (req: AuthRequest, res: Response, next: NextFunction) => {
  authenticateJwt(req, res, async () => {
    try {
      const rawAdmins = process.env.ADMIN_EMAILS || 'ronakvora47@gmail.com';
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
