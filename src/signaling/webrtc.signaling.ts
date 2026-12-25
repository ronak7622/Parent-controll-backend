import crypto from 'crypto';
import { Server as SocketIOServer, Socket } from 'socket.io';
import { Server as HttpServer } from 'http';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { config } from '../config/env';
import { Device, enrichDeviceWithOnlineStatus } from '../models/Device';
import { AppLimit } from '../models/AppLimit';
import { AppBlockRule } from '../models/AppBlockRule';
import { LiveUsageService } from '../services/LiveUsageService';
import { cacheService, getRedisClient } from '../services/cache.service';
import { ConfigService } from '../services/ConfigService';
import { decryptDeterministic, decryptText } from '../utils/crypto.utils';
import { sendFcmDataCommand } from '../services/fcm.service';
import { User } from '../models/User';

let signalingIo: any = null;
let ackPubRedis: Redis | null = null;
const pendingCommandAcks = new Map<string, (data: any) => void>();
const pendingDevicePings = new Map<string, Set<(data: any) => void>>();

const ACK_RELAY_CHANNEL = 'sig:ack_relay';
const CHILD_ONLINE_PREFIX = 'sig:child_online:';
const PRESENCE_PING_COOLDOWN_PREFIX = 'sig:presence_ping_cd:';
const PRESENCE_PING_COOLDOWN_SEC = 25;
const localPresencePingCooldown = new Map<string, number>();

const acquirePresencePingSlot = async (deviceId: string): Promise<boolean> => {
  const redis = getRedisClient();
  if (redis && redis.status === 'ready') {
    try {
      const res = await redis.set(`${PRESENCE_PING_COOLDOWN_PREFIX}${deviceId}`, '1', 'EX', PRESENCE_PING_COOLDOWN_SEC, 'NX');
      return res === 'OK';
    } catch {}
  }
  const now = Date.now();
  const last = localPresencePingCooldown.get(deviceId) || 0;
  if (now - last < PRESENCE_PING_COOLDOWN_SEC * 1000) return false;
  localPresencePingCooldown.set(deviceId, now);
  return true;
};

const resolveLocalAck = (ackId?: string, deviceId?: string, data?: any) => {
  if (ackId) {
    const resolver = pendingCommandAcks.get(ackId);
    if (resolver) {
      pendingCommandAcks.delete(ackId);
      resolver(data);
      return true;
    }
  }
  if (deviceId) {
    const waiters = pendingDevicePings.get(deviceId);
    if (waiters && waiters.size > 0) {
      for (const resolvePing of Array.from(waiters)) {
        resolvePing(data);
      }
      return true;
    }
  }
  return false;
};

const isSocketAuthorizedForDevice = (socket: Socket, targetDeviceId?: string): boolean => {
  if (!socket.data?.auth || !targetDeviceId) return false;
  return (
    socket.data.deviceId === targetDeviceId ||
    socket.rooms.has(targetDeviceId)
  );
};

const verifySocketAuthActive = async (auth: any): Promise<boolean> => {
  if (!auth) return false;
  if (auth.kind === 'refresh') return false;
  if (auth.kind === 'device') {
    if (!auth.deviceId) return false;
    const key = `dev_auth:${auth.deviceId}`;
    try {
      const state = await cacheService.get<string>(key);
      if (state === 'revoked') return false;
      if (state === 'active') return true;
      const exists = await Device.exists({ deviceId: auth.deviceId, isPaired: true });
      await cacheService.set(key, exists ? 'active' : 'revoked', exists ? 120 : 300).catch(() => {});
      return Boolean(exists);
    } catch {
      return false;
    }
  }
  const uid = auth.userId || auth.id || auth._id;
  if (!uid) return false;
  try {
    if (auth.sessionId) {
      const sessKey = `user_session_${uid}`;
      const activeSid = await cacheService.get<string>(sessKey);
      if (activeSid) {
        return activeSid === auth.sessionId;
      }
      const dbUser = await User.findById(uid).select('currentSessionId').lean();
      if (!dbUser || !dbUser.currentSessionId) return false;
      await cacheService.set(sessKey, dbUser.currentSessionId, 3600).catch(() => {});
      return dbUser.currentSessionId === auth.sessionId;
    }
    // Reject legacy parent JWTs missing sessionId (matches HTTP authenticateJwt)
    return false;
  } catch {
    return false;
  }
};

export const setupWebRtcSignaling = (httpServer: HttpServer): SocketIOServer => {
  const allowedCorsOrigins = (process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  const defaultProdOrigins = [
    'https://childprotect.info',
    'https://www.childprotect.info',
    'https://api.childprotect.info',
  ];
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin:
        allowedCorsOrigins.length > 0
          ? allowedCorsOrigins
          : config.env === 'production'
            ? defaultProdOrigins
            : '*',
      methods: ['GET', 'POST'],
    },
    pingInterval: 30000,
    pingTimeout: 25000,
  });

  if (config.redisUri) {
    try {
      const pubClient = new Redis(config.redisUri, {
        maxRetriesPerRequest: null,
      });
      pubClient.on('error', (err) => console.warn('[SOCKET.IO-REDIS-PUB-WARN]', err.message));
      const subClient = pubClient.duplicate();
      subClient.on('error', (err) => console.warn('[SOCKET.IO-REDIS-SUB-WARN]', err.message));
      io.adapter(createAdapter(pubClient, subClient));
      ackPubRedis = pubClient;

      // Cross-instance command/ping ACK subscriber (no extra box dependency beyond Redis)
      const ackSubClient = pubClient.duplicate();
      ackSubClient.on('error', (err) => console.warn('[SOCKET.IO-ACK-SUB-WARN]', err.message));
      ackSubClient.subscribe(ACK_RELAY_CHANNEL).catch(() => {});
      ackSubClient.on('message', (channel, message) => {
        if (channel !== ACK_RELAY_CHANNEL) return;
        try {
          const parsed = JSON.parse(message);
          resolveLocalAck(parsed?.ackId, parsed?.deviceId, parsed?.data);
        } catch {}
      });
      console.log('[SOCKET.IO-REDIS] Redis Adapter & cross-box ACK relay attached.');
    } catch (err: any) {
      console.warn('[SOCKET.IO-REDIS-WARN] Could not attach Redis Adapter:', err.message);
    }
  } else if (config.env === 'production') {
    console.error('[SOCKET.IO-REDIS-CRITICAL] REDIS_URI is missing in production! Socket.IO is running in single-node in-memory mode — cross-box signaling will NOT work when scaling horizontally.');
  }

  const signalingNamespace = io.of('/webrtc-signaling');
  signalingIo = signalingNamespace;

  // Socket authentication middleware
  signalingNamespace.use(async (socket: Socket, next: (err?: Error) => void) => {
    try {
      const authHeader = socket.handshake.headers?.authorization;
      let token = socket.handshake.auth?.token;
      if (!token && authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.substring(7);
      }
      if (!token && typeof socket.handshake.headers?.cookie === 'string') {
        const cookieMatch = socket.handshake.headers.cookie
          .split(';')
          .map((c) => c.trim())
          .find((c) => c.startsWith('parent_auth_session='));
        if (cookieMatch) {
          token = decodeURIComponent(cookieMatch.slice('parent_auth_session='.length));
        }
      }

      if (token) {
        const decoded: any = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
        const active = await verifySocketAuthActive(decoded);
        if (!active) {
          return next(new Error('SESSION_REVOKED'));
        }
        socket.data.auth = decoded;
      }
      return next();
    } catch (err: any) {
      console.warn(`[WEBRTC-AUTH-WARN] Handshake token rejected: ${err.message}`);
      return next(new Error('INVALID_TOKEN'));
    }
  });

  signalingNamespace.on('connection', (socket: Socket) => {
    console.log(`[WEBRTC-SIGNALING] New socket connected: ${socket.id}`);
    const initialUserId = socket.data.auth?.userId || socket.data.auth?.id || socket.data.auth?._id;
    if (initialUserId) {
      socket.join(`user_${initialUserId}`);
      socket.join(`parent_${initialUserId}`);
    } else if (!socket.data.auth) {
      // Prevent unauthenticated idle sockets from holding memory indefinitely
      const unauthTimer = setTimeout(() => {
        if (!socket.data.auth && socket.connected) {
          socket.disconnect(true);
        }
      }, 15_000);
      unauthTimer.unref?.();
      socket.once('disconnect', () => clearTimeout(unauthTimer));
    }

    // Join room identified by deviceId (Handles both 'join-room' and 'register-device')
    const handleJoinRoom = async (data: any) => {
      const rawDeviceId = typeof data === 'string' ? data : (data?.deviceId || data);

      // Extract auth from socket handshake or event payload fallback
      let auth = socket.data.auth;
      if (!auth && typeof data === 'object') {
        const payloadToken = data.token || data.jwt || data.parentToken || data.deviceToken;
        if (payloadToken) {
          try {
            const verified = jwt.verify(payloadToken, config.jwtSecret, { algorithms: ['HS256'] });
            if (await verifySocketAuthActive(verified)) {
              auth = verified;
              socket.data.auth = auth;
            } else {
              socket.emit('error', { message: 'Session revoked or device unpaired' });
              socket.disconnect(true);
              return;
            }
          } catch (_) {}
        }
      }

      if (auth && !(await verifySocketAuthActive(auth))) {
        socket.emit('error', { message: 'Session revoked or device unpaired' });
        socket.disconnect(true);
        return;
      }

      if (auth && (auth.userId || auth.id || auth._id)) {
        const uid = auth.userId || auth.id || auth._id;
        socket.join(`user_${uid}`);
        socket.join(`parent_${uid}`);
      }

      if (!rawDeviceId) return;

      if (!auth) {
        console.warn(`[WEBRTC-ROOM] Unauthenticated join attempt for socket ${socket.id}`);
        socket.emit('error', { message: 'Unauthorized room join: Missing token' });
        return;
      }

      let targetDeviceId = rawDeviceId;

      if (auth.kind === 'device') {
        if (auth.deviceId !== rawDeviceId) {
          const isObjId = mongoose.isValidObjectId(rawDeviceId);
          const dev = await Device.findOne({
            $or: [
              { deviceId: rawDeviceId },
              ...(isObjId ? [{ _id: rawDeviceId }] : [])
            ]
          });
          if (!dev || dev.deviceId !== auth.deviceId) {
            console.warn(`[WEBRTC-ROOM] Device token mismatch for socket ${socket.id}: token device ${auth.deviceId} != target room ${rawDeviceId}`);
            socket.emit('error', { message: 'Unauthorized room join: Device ID mismatch' });
            return;
          }
        }
        targetDeviceId = auth.deviceId;
      } else if (auth.userId) {
        const isObjId = mongoose.isValidObjectId(rawDeviceId);
        const ownedDev = await Device.findOne({
          $or: [
            { deviceId: rawDeviceId },
            ...(isObjId ? [{ _id: rawDeviceId }] : [])
          ],
          parentUserId: auth.userId,
        }).select('deviceId parentUserId');

        if (!ownedDev) {
          console.warn(`[WEBRTC-ROOM] Parent ${auth.userId} attempted unauthorized join for device ${rawDeviceId}`);
          socket.emit('error', { message: 'Unauthorized room join: Not device owner' });
          return;
        }
        targetDeviceId = ownedDev.deviceId;
      } else {
        socket.emit('error', { message: 'Unauthorized room join' });
        return;
      }

      // Derive authoritative role from verified JWT (never trust client-supplied data.role)
      const role: 'child' | 'parent' = auth.kind === 'device' ? 'child' : 'parent';

      // ── ONE CHILD = ONE SOCKET ──────────────────────────────────────────────
      // Before this child joins, evict any STALE/ghost child socket already in this
      // device room. Ghost sockets (left over from reconnects / renew / network churn
      // where the old connection was not cleaned up) cause live stream requests and
      // WebRTC signalling (offer/answer/ICE) to be duplicated or routed to a dead peer
      // — which makes Live get stuck on "connecting" and then fail. Keeping exactly one
      // live child socket per device fixes that and also lowers memory/connection cost.
      if (role === 'child') {
        try {
          // Cross-instance eviction: fetchSockets() returns matching sockets across ALL backend
          // instances via the Redis adapter (adapter.rooms is LOCAL-only and would miss a ghost
          // socket living on another server). This keeps "one child = one socket" correct when
          // horizontally scaled to multiple OVH boxes.
          const existing = await signalingNamespace.in(targetDeviceId).fetchSockets();
          for (const other of existing) {
            if (other.id === socket.id) continue;
            if (other.data?.role === 'child') {
              console.log(`[WEBRTC-ROOM] Evicting stale child socket ${other.id} for device ${targetDeviceId} (replaced by ${socket.id})`);
              try { other.leave(targetDeviceId); } catch (_) {}
              try { other.disconnect(true); } catch (_) {}
            }
          }
        } catch (e: any) {
          console.warn(`[WEBRTC-ROOM] Stale child-socket eviction skipped: ${e?.message}`);
        }
      }

      socket.data.role = role;
      socket.data.deviceId = targetDeviceId;
      socket.join(targetDeviceId);
      if (rawDeviceId !== targetDeviceId) {
        socket.join(rawDeviceId);
      }
      if (auth.userId) {
        socket.join(`user_${auth.userId}`);
        socket.join(`parent_${auth.userId}`);
      }

      console.log(`[WEBRTC-ROOM] Socket ${socket.id} (${role}) joined room: ${targetDeviceId} (raw: ${rawDeviceId})`);
      socket.to(targetDeviceId).emit('peer-joined', { socketId: socket.id, role });
      if (rawDeviceId !== targetDeviceId) {
        socket.to(rawDeviceId).emit('peer-joined', { socketId: socket.id, role });
      }

      if (role === 'child') {
        const redis = getRedisClient();
        if (redis && redis.status === 'ready') {
          redis.set(`${CHILD_ONLINE_PREFIX}${targetDeviceId}`, socket.id, 'EX', 180).catch(() => {});
        }
        // Keep Redis presence fresh on Engine.IO heartbeats (pingInterval = 30s) so idle
        // child sockets on Box B never falsely expire as OFFLINE after 120s.
        if (!socket.data._presenceHeartbeatBound && socket.conn) {
          socket.data._presenceHeartbeatBound = true;
          socket.conn.on('heartbeat', () => {
            const devId = socket.data?.deviceId;
            const r = getRedisClient();
            if (socket.data?.role === 'child' && devId && r && r.status === 'ready') {
              r.set(`${CHILD_ONLINE_PREFIX}${devId}`, socket.id, 'EX', 180).catch(() => {});
            }
          });
        }
        try {
          const dev = await Device.findOne({ deviceId: targetDeviceId }).lean();
          if (dev && dev.appRemoved === true) {
            console.log(`[WEBRTC-ROOM] Device ${targetDeviceId} joined signaling socket while marked appRemoved. Auto-restoring device monitoring!`);
            await Device.updateOne(
              { deviceId: targetDeviceId },
              { $set: { appRemoved: false, appRemovedAt: null, appRemovedNotifiedAt: null } }
            );
          }
          const now = new Date();
          await Device.updateOne(
            { deviceId: targetDeviceId },
            { $set: { isOnline: true, lastSeenAt: now, appRemoved: false, appRemovedAt: null, appRemovedNotifiedAt: null } }
          );
          socket.to(targetDeviceId).emit('device-status-changed', {
            deviceId: targetDeviceId,
            isOnline: true,
            appRemoved: false,
            lastSeenAt: now.toISOString(),
          });
          if (dev) {
            if (dev.blockedPhoneNumbers && dev.blockedPhoneNumbers.length > 0) {
              socket.emit('update-blocked-numbers', {
                blockedPhoneNumbers: dev.blockedPhoneNumbers.map((p: string) => decryptDeterministic(p, targetDeviceId) || p),
              });
            }
            if (dev.blockedOutgoingPhoneNumbers && dev.blockedOutgoingPhoneNumbers.length > 0) {
              socket.emit('update-blocked-outgoing-numbers', {
                blockedOutgoingPhoneNumbers: dev.blockedOutgoingPhoneNumbers.map((p: string) => decryptDeterministic(p, targetDeviceId) || p),
              });
            }

            const [appLimits, appBlockRules] = await Promise.all([
              AppLimit.find({ deviceId: targetDeviceId, isEnabled: true }).lean(),
              AppBlockRule.find({ deviceId: targetDeviceId, isBlocked: true }).lean(),
            ]);
            socket.emit('remote-command', {
              command: 'UPDATE_RULES',
              deviceId: targetDeviceId,
              appLimits,
              appBlockRules,
            });
          }
        } catch (err: any) {
          console.error(`[WEBRTC-ROOM] Error syncing rules/numbers to child: ${err?.message}`);
        }
      }
    };

    const triggerDemandPresencePing = async (targetDeviceId: string) => {
      if (!targetDeviceId || targetDeviceId.startsWith('session_') || targetDeviceId.startsWith('demo_')) return;
      const allowed = await acquirePresencePingSlot(targetDeviceId);
      if (!allowed) return;
      try {
        const childOnline = await isChildInRoom(targetDeviceId);
        if (childOnline) {
          // Child socket is already connected — lightweight ping keeps presence fresh without FCM wake
          signalingNamespace.to(targetDeviceId).emit('remote-command', {
            command: 'PING_PRESENCE',
            deviceId: targetDeviceId,
          });
          return;
        }
        const dev = await Device.findOne({ deviceId: targetDeviceId }).select('fcmToken appRemoved isPaired').lean();
        if (!dev || dev.appRemoved === true || dev.isPaired === false || !dev.fcmToken) return;
        const rawToken = decryptText(dev.fcmToken, targetDeviceId) || dev.fcmToken;
        if (!rawToken) return;
        await sendFcmDataCommand(rawToken, 'PING_PRESENCE', {
          action: 'PING_PRESENCE',
          command: 'PING_PRESENCE',
          deviceId: targetDeviceId,
        }, targetDeviceId).catch(() => {});
      } catch (err: any) {
        console.warn(`[WEBRTC-PRESENCE-PING] Error for ${targetDeviceId}: ${err?.message}`);
      }
    };

    socket.on('join-room', async (data: any) => {
      await handleJoinRoom(data);
      if (socket.data.role === 'parent' && socket.data.deviceId) {
        void triggerDemandPresencePing(socket.data.deviceId);
      }
    });
    socket.on('register-device', handleJoinRoom);

    // Demand-driven presence check from active parent app/web while parent is viewing a device
    socket.on('ping-presence', (data: any) => {
      const targetDeviceId = data?.deviceId || socket.data.deviceId;
      if (!targetDeviceId || socket.data.role !== 'parent' || !isSocketAuthorizedForDevice(socket, targetDeviceId)) return;
      void triggerDemandPresencePing(targetDeviceId);
    });

    socket.on('device-app-removed', async (data: any) => {
      const devId = data?.deviceId || socket.data.deviceId;
      if (socket.data.role !== 'child' || !devId || !isSocketAuthorizedForDevice(socket, devId)) {
        console.warn(`[WEBRTC-APP-REMOVED] Unauthorized socket emit rejected for ${devId}`);
        return;
      }
      console.log(`[WEBRTC-APP-REMOVED] Received device-app-removed via socket for ${devId}`);
      try {
        const { reportAppRemoved } = require('../controllers/device.controller');
        await reportAppRemoved({ params: { deviceId: devId }, body: data }, {
          status: () => ({ json: () => {} }),
          json: () => {},
        });
      } catch (err: any) {
        console.error('[WEBRTC-APP-REMOVED] Error handling device-app-removed socket:', err.message);
      }
    });

    // Returns true if a socket with role 'child' is currently in the given room.
    // Checks fast local adapter first, O(1) Redis presence second, and fetchSockets() only if Redis is unavailable.
    const isChildInRoom = async (deviceId: string): Promise<boolean> => {
      const roomSockets = signalingNamespace.adapter.rooms.get(deviceId);
      if (roomSockets && roomSockets.size > 0) {
        for (const sId of roomSockets) {
          const s = signalingNamespace.sockets.get(sId);
          if (s && s.data?.role === 'child') return true;
        }
      }
      const redis = getRedisClient();
      if (redis && redis.status === 'ready') {
        try {
          const onlineSid = await redis.get(`${CHILD_ONLINE_PREFIX}${deviceId}`);
          if (onlineSid && onlineSid !== socket.id) return true;
        } catch {}
      }
      try {
        const sockets = await signalingNamespace.in(deviceId).fetchSockets();
        const foundChild = sockets.find((s) => s.id !== socket.id && s.data?.role === 'child');
        if (foundChild) {
          if (redis && redis.status === 'ready') {
            redis.set(`${CHILD_ONLINE_PREFIX}${deviceId}`, foundChild.id, 'EX', 180).catch(() => {});
          }
          return true;
        }
        return false;
      } catch (_err) {
        return false;
      }
    };

    // Request Stream Signal (from Parent to Child)
    socket.on('request-stream', async (data: any) => {
      const inputDeviceId = data?.deviceId;
      if (!inputDeviceId) return;

      const auth = socket.data.auth;
      if (!auth || !auth.userId) {
        console.warn(`[WEBRTC-REQUEST] Unauthenticated stream request from socket ${socket.id}`);
        socket.emit('stream-failed', {
          deviceId: inputDeviceId,
          type: data?.type,
          reason: 'UNAUTHORIZED',
          message: 'Authentication required to request stream.',
        });
        return;
      }

      const isObjId = mongoose.isValidObjectId(inputDeviceId);
      const ownedDev = await Device.findOne({
        $or: [
          { deviceId: inputDeviceId },
          ...(isObjId ? [{ _id: inputDeviceId }] : []),
        ],
        parentUserId: auth.userId,
      }).select('deviceId').lean();

      if (!ownedDev || !ownedDev.deviceId) {
        console.warn(`[WEBRTC-REQUEST] Parent ${auth.userId} denied stream for unowned device ${inputDeviceId}`);
        socket.emit('stream-failed', {
          deviceId: inputDeviceId,
          type: data?.type,
          reason: 'FORBIDDEN',
          message: 'You are not authorized to access this device.',
        });
        return;
      }

      const targetDeviceId = ownedDev.deviceId;

      console.log(`[WEBRTC-REQUEST] Relaying stream request for device: ${targetDeviceId} (raw: ${inputDeviceId}), type: ${data?.type}`);

      const sessionId = data?.sessionId || `live_${targetDeviceId}_${Date.now()}`;
      if (!data) data = {};
      data.sessionId = sessionId;

      // Subscription & Live Usage Enforcement Check (§3 & §10)
      try {
        const { StorageAccountingService } = require('../services/StorageAccountingService');
        const parentUserId = await StorageAccountingService.resolveParentUserId(targetDeviceId);
        if (parentUserId) {
          const grant = await LiveUsageService.grantSession({
            sessionId,
            parentUserId,
            deviceId: targetDeviceId,
            rawDeviceId: inputDeviceId,
            parentSocketId: socket.id,
            type: data?.type || 'camera',
          });

          if (!grant.allowed) {
            console.warn(`[WEBRTC-REQUEST-REJECTED] Device ${targetDeviceId}: ${grant.reason} - ${grant.message}`);
            socket.emit('stream-failed', {
              deviceId: inputDeviceId,
              type: data?.type,
              sessionId,
              reason: grant.reason || 'LIVE_MINUTES_EXCEEDED',
              message: grant.message || 'Daily live limit & booster minutes exhausted. Buy a booster or try again tomorrow.',
              canRetry: grant.canRetry ?? false,
            });
            return;
          }
        }
      } catch (err: any) {
        console.warn(`[WEBRTC-LIVE-CHECK-WARN] ${err?.message}`);
      }

      const childPresentInitially = (await isChildInRoom(targetDeviceId)) || (await isChildInRoom(inputDeviceId));
      if (!childPresentInitially) {
        console.warn(`[WEBRTC-REQUEST] No child socket in room ${targetDeviceId} / ${inputDeviceId} yet. Sending FCM wakeup push...`);
        try {
          const dev = await Device.findOne({ $or: [{ deviceId: targetDeviceId }, { deviceId: inputDeviceId }] });
          if (dev?.fcmToken) {
            const { sendFcmDataCommand } = require('../services/fcm.service');
            await sendFcmDataCommand(dev.fcmToken, 'REQUEST_STREAM', {
              type: data?.type || 'camera',
              sessionId: data?.sessionId || '',
              deviceId: dev.deviceId,
            }, dev.deviceId).catch(() => {});
          }
        } catch (_) {}

        await new Promise((resolve) => setTimeout(resolve, 3000));
        const childPresentRetry = (await isChildInRoom(targetDeviceId)) || (await isChildInRoom(inputDeviceId));
        if (!childPresentRetry) {
          console.warn(`[WEBRTC-REQUEST] Still no child socket in room ${targetDeviceId} after grace period! Emitting stream-failed (DEVICE_OFFLINE)`);
          LiveUsageService.cancelSession(sessionId, targetDeviceId, socket.id);
          try {
            await Device.updateMany({ $or: [{ deviceId: targetDeviceId }, { deviceId: inputDeviceId }] }, { $set: { isOnline: false } });
            signalingNamespace.to(targetDeviceId).emit('device-status-changed', {
              deviceId: targetDeviceId,
              isOnline: false,
            });
            if (inputDeviceId !== targetDeviceId) {
              signalingNamespace.to(inputDeviceId).emit('device-status-changed', {
                deviceId: inputDeviceId,
                isOnline: false,
              });
            }
          } catch (_) {}
          socket.emit('stream-failed', {
            deviceId: inputDeviceId,
            type: data?.type,
            sessionId: data?.sessionId,
            reason: 'DEVICE_OFFLINE',
            message: 'Child device is offline or shut down',
          });
          return;
        }
      }

      // Mutual Exclusivity Check: If child is currently recording, reject stream request immediately!
      try {
        const { Recording } = require('../models/Recording');
        const activeRec = await Recording.findOne({
          deviceId: { $in: [targetDeviceId, inputDeviceId] },
          status: { $in: ['in_progress', 'saving'] }
        });
        if (activeRec) {
          const elapsed = Math.max(0, Math.floor((Date.now() - activeRec.startedAt.getTime()) / 1000));
          const remaining = Math.max(0, activeRec.durationSeconds - elapsed);
          console.warn(`[WEBRTC-REQUEST] Device ${targetDeviceId} has active ${activeRec.recordingType} recording! Emitting stream-failed (RECORDING_IN_PROGRESS)`);
          LiveUsageService.cancelSession(sessionId, targetDeviceId, socket.id);
          socket.emit('stream-failed', {
            deviceId: inputDeviceId,
            type: data?.type,
            sessionId: data?.sessionId,
            reason: 'RECORDING_IN_PROGRESS',
            message: `Active ${activeRec.recordingType} recording in progress on child device`,
            activeSession: {
              sessionId: activeRec.sessionId,
              recordingType: activeRec.recordingType,
              durationSeconds: activeRec.durationSeconds,
              elapsedSeconds: elapsed,
              remainingSeconds: remaining,
              startedAt: activeRec.startedAt,
            },
          });
          return;
        }
      } catch (dbErr: any) {
        console.error('[WEBRTC-REQUEST-DB-CHECK-ERROR]', dbErr?.message);
      }

      // Resolve dynamic stream quality config (liveVideo / liveMirror) from Config table
      let streamConfig: Record<string, any> | undefined;
      try {
        const reqType = String(data?.type || '').toLowerCase();
        if (reqType === 'camera' || reqType === 'mirror') {
          const opts = await ConfigService.getMergedOptions();
          const cfgRoot = reqType === 'camera' ? opts?.liveVideo : opts?.liveMirror;
          const fallbackProfile = reqType === 'camera'
            ? { width: 1280, height: 720, fps: 24, maxBitrateBps: 1200000, minBitrateBps: 300000 }
            : { width: 720, height: 1280, fps: 20, maxBitrateBps: 1200000, minBitrateBps: 350000 };
          const qualityKey = String(data?.quality || cfgRoot?.defaultQuality || 'medium').toLowerCase();
          const profile = cfgRoot?.options?.[qualityKey] || cfgRoot?.options?.medium || fallbackProfile;
          streamConfig = {
            quality: qualityKey,
            width: Number(profile.width) || fallbackProfile.width,
            height: Number(profile.height) || fallbackProfile.height,
            fps: Number(profile.fps) || fallbackProfile.fps,
            maxBitrateBps: Number(profile.maxBitrateBps) || fallbackProfile.maxBitrateBps,
            minBitrateBps: Number(profile.minBitrateBps) || fallbackProfile.minBitrateBps,
          };
        }
      } catch (_) {}

      const forwardPayload = streamConfig
        ? { ...data, streamConfig }
        : data;

      socket.to(targetDeviceId).emit('remote-request', { ...forwardPayload, deviceId: targetDeviceId });
      socket.to(targetDeviceId).emit('request-stream', { ...forwardPayload, deviceId: targetDeviceId });
      if (inputDeviceId !== targetDeviceId) {
        socket.to(inputDeviceId).emit('remote-request', forwardPayload);
        socket.to(inputDeviceId).emit('request-stream', forwardPayload);
      }
    });

    // Handle stream failure / screen off notification
    socket.on('stream-failed', (data: any) => {
      const deviceId = data?.deviceId || socket.data?.deviceId;
      if (!deviceId || !isSocketAuthorizedForDevice(socket, deviceId)) return;
      const sessId = data?.sessionId;
      LiveUsageService.cancelSession(sessId, deviceId, socket.id);
      console.log(`[WEBRTC-FAILED] Stream failed reported for device: ${deviceId}, reason: ${data?.reason}`);
      socket.to(deviceId).emit('stream-failed', data);
    });

    socket.on('screenshot-failed', (data: any) => {
      const deviceId = data?.deviceId || socket.data?.deviceId;
      if (!deviceId || !isSocketAuthorizedForDevice(socket, deviceId)) return;
      console.log(`[WEBRTC-FAILED] Screenshot/Stream failed reported for device: ${deviceId}, reason: ${data?.reason}`);
      socket.to(deviceId).emit('stream-failed', {
        deviceId,
        reason: data?.reason || 'SCREEN_OFF',
        message: data?.message || 'Child Device Screen is OFF',
      });
      socket.to(deviceId).emit('recording-failed', {
        deviceId,
        reason: data?.reason || 'SCREEN_OFF',
        message: data?.message || 'Child Device Screen is OFF',
        sessionId: data?.sessionId || data?.reqId,
      });
      socket.to(deviceId).emit('screenshot-failed', data);
    });

    const broadcastToDeviceRooms = async (rawDevId: string, sessId: string | undefined, eventName: string, payload: any) => {
      const targetRooms = new Set<string>();
      if (rawDevId) targetRooms.add(String(rawDevId));
      try {
        const { Device } = require('../models/Device');
        const isObjId = mongoose.isValidObjectId(rawDevId);
        let dev = rawDevId ? await Device.findOne({
          $or: [
            { deviceId: rawDevId },
            ...(isObjId ? [{ _id: rawDevId }] : [])
          ]
        }) : null;

        if (!dev && sessId) {
          const { Recording } = require('../models/Recording');
          const rec = await Recording.findOne({ sessionId: sessId });
          if (rec) {
            targetRooms.add(rec.deviceId);
            dev = await Device.findOne({
              $or: [
                { deviceId: rec.deviceId },
                ...(mongoose.isValidObjectId(rec.deviceId) ? [{ _id: rec.deviceId }] : [])
              ]
            });
          }
        }
        if (dev) {
          if (dev.deviceId) targetRooms.add(String(dev.deviceId));
          if (dev._id) targetRooms.add(dev._id.toString());
        }
      } catch (err: any) {
        console.error(`[WEBRTC-BROADCAST-${eventName}-ROOMS-ERROR]`, err?.message);
      }

      for (const room of targetRooms) {
        signalingNamespace.to(room).emit(eventName, payload);
      }
    };

    socket.on('recording-failed', async (data: any) => {
      const deviceId = data?.deviceId || socket.data?.deviceId;
      if (!deviceId || !isSocketAuthorizedForDevice(socket, deviceId)) return;
      const sessionId = data?.sessionId || data?.reqId;
      console.log(`[WEBRTC-FAILED] Recording failed reported for device: ${deviceId}, sessionId: ${sessionId}, reason: ${data?.reason}`);
      try {
        const { Recording } = require('../models/Recording');
        if (sessionId) {
          await Recording.updateOne({ sessionId, deviceId }, { $set: { status: 'failed', endedAt: new Date() } });
        } else {
          await Recording.updateMany({ deviceId, status: { $in: ['in_progress', 'saving'] } }, { $set: { status: 'failed', endedAt: new Date() } });
        }
      } catch (dbErr: any) {
        console.error('[WEBRTC-FAILED-DB-UPDATE-ERROR]', dbErr?.message);
      }
      await broadcastToDeviceRooms(deviceId, sessionId, 'recording-failed', data);
      await broadcastToDeviceRooms(deviceId, sessionId, 'stream-failed', data);
    });

    socket.on('recording-started', async (data: any) => {
      const deviceId = data?.deviceId || socket.data?.deviceId;
      if (!deviceId || !isSocketAuthorizedForDevice(socket, deviceId)) return;
      const sessionId = data?.sessionId;
      console.log(`[WEBRTC-RECORDING-STARTED] Recording started reported for device: ${deviceId}, sessionId: ${sessionId}, type: ${data?.recordingType}`);
      try {
        const { Recording } = require('../models/Recording');
        if (sessionId) {
          await Recording.updateOne(
            { sessionId, deviceId },
            { $set: { startedAt: new Date(), status: 'in_progress', childStarted: true } }
          );
        } else {
          await Recording.updateOne(
            { deviceId, status: 'in_progress' },
            { $set: { startedAt: new Date(), childStarted: true } }
          );
        }
      } catch (dbErr: any) {
        console.error('[WEBRTC-RECORDING-STARTED-DB-ERROR]', dbErr?.message);
      }
      await broadcastToDeviceRooms(deviceId, sessionId, 'recording-started', data);
    });

    // Remote Commands (Screenshot, Disconnect, etc.) — parent role only
    socket.on('remote-command', (data: any) => {
      const deviceId = data?.deviceId;
      if (!deviceId || socket.data.role !== 'parent' || !isSocketAuthorizedForDevice(socket, deviceId)) return;
      console.log(`[WEBRTC-COMMAND] Relaying command for device: ${deviceId}, command: ${data?.command}`);
      socket.to(deviceId).emit('remote-command', data);
    });

    socket.on('remote-command-ack', (data: any) => {
      if (!socket.data.auth) return;
      const ackId = data?.ackId;
      if (!ackId) return;
      if (data?.deviceId && !isSocketAuthorizedForDevice(socket, data.deviceId)) return;
      if (!resolveLocalAck(ackId, undefined, data) && ackPubRedis && ackPubRedis.status === 'ready') {
        ackPubRedis.publish(ACK_RELAY_CHANNEL, JSON.stringify({ ackId, data })).catch(() => {});
      }
    });

    // Relay SDP Offer (from Child or Parent)
    socket.on('offer', (data: any) => {
      const deviceId = data?.deviceId;
      if (!deviceId || !isSocketAuthorizedForDevice(socket, deviceId)) return;
      LiveUsageService.markMediaConnected(data?.sessionId, deviceId, socket.id);
      const rawOffer = data?.offer || data?.sdp;
      const offerObj = typeof rawOffer === 'object' ? rawOffer : { type: 'offer', sdp: rawOffer };
      const sdpStr = typeof rawOffer === 'string' ? rawOffer : (rawOffer?.sdp || '');

      const payload = {
        offer: offerObj,
        sdp: offerObj,
        sdpString: sdpStr,
        type: 'offer',
        from: socket.id,
        sessionId: data?.sessionId,
        deviceId
      };

      console.log(`[WEBRTC-OFFER] Relaying SDP offer for room: ${deviceId}`);
      if (deviceId) {
        socket.to(deviceId).emit('offer', payload);
        if (socket.data.deviceId && socket.data.deviceId !== deviceId) {
          socket.to(socket.data.deviceId).emit('offer', payload);
        }
      }
    });

    // Relay SDP Answer
    socket.on('answer', (data: any) => {
      const deviceId = data?.deviceId;
      if (!deviceId || !isSocketAuthorizedForDevice(socket, deviceId)) return;
      LiveUsageService.markMediaConnected(data?.sessionId, deviceId, socket.id);
      const rawAnswer = data?.answer || data?.sdp;
      const answerObj = typeof rawAnswer === 'object' ? rawAnswer : { type: 'answer', sdp: rawAnswer };
      const sdpStr = typeof rawAnswer === 'string' ? rawAnswer : (rawAnswer?.sdp || '');

      const payload = {
        answer: answerObj,
        sdp: answerObj,
        sdpString: sdpStr,
        type: 'answer',
        from: socket.id,
        sessionId: data?.sessionId,
        deviceId
      };

      console.log(`[WEBRTC-ANSWER] Relaying SDP answer for room: ${deviceId}`);
      if (deviceId) {
        socket.to(deviceId).emit('answer', payload);
        if (socket.data.deviceId && socket.data.deviceId !== deviceId) {
          socket.to(socket.data.deviceId).emit('answer', payload);
        }
      }
    });

    // Relay ICE Candidates
    socket.on('ice-candidate', (data: any) => {
      const deviceId = data?.deviceId;
      if (!deviceId || !isSocketAuthorizedForDevice(socket, deviceId)) return;
      const cand = data?.candidate;
      const candObj = typeof cand === 'object' ? cand : { candidate: cand, sdpMid: data?.sdpMid || '0', sdpMLineIndex: data?.sdpMLineIndex || 0 };

      const payload = {
        candidate: candObj,
        sdpMid: candObj?.sdpMid || data?.sdpMid,
        sdpMLineIndex: candObj?.sdpMLineIndex ?? data?.sdpMLineIndex,
        from: socket.id,
        sessionId: data?.sessionId,
        deviceId
      };

      if (deviceId) {
        socket.to(deviceId).emit('ice-candidate', payload);
        if (socket.data.deviceId && socket.data.deviceId !== deviceId) {
          socket.to(socket.data.deviceId).emit('ice-candidate', payload);
        }
      }
    });

    // Stop Stream Signal
    socket.on('stop-stream', async (data: any) => {
      const deviceId = typeof data === 'string' ? data : data?.deviceId;
      if (deviceId && !isSocketAuthorizedForDevice(socket, deviceId)) return;
      const sessId = typeof data === 'object' ? data?.sessionId : undefined;
      console.log(`[WEBRTC-STOP] Stop stream requested for room: ${deviceId}, sessionId: ${sessId}`);

      const session = LiveUsageService.findSession(sessId, deviceId, socket.id);
      if (session) {
        // If an untargeted stop-stream (without sessionId) arrives from child while session is newly connecting (< 4s), ignore it
        if (!sessId && socket.data.role === 'child' && Date.now() - session.startedAt.getTime() < 4000) {
          console.warn(`[WEBRTC-STOP-IGNORED] Ignoring untargeted child stop-stream for newly connecting session ${session.sessionId}`);
          return;
        }
      }

      await LiveUsageService.endSession(sessId || deviceId || socket.id, 'STOP_STREAM');

      if (deviceId) {
        socket.to(deviceId).emit('stop-stream', { deviceId, sessionId: sessId });
        if (socket.data.deviceId && socket.data.deviceId !== deviceId) {
          socket.to(socket.data.deviceId).emit('stop-stream', { deviceId, sessionId: sessId });
        }
      }
    });

    // Camera Status Relay (e.g. CAMERA_IN_USE, CAMERA_RESUMED)
    socket.on('camera-status', (data: any) => {
      const deviceId = data?.deviceId;
      if (!deviceId || !isSocketAuthorizedForDevice(socket, deviceId)) return;
      console.log(`[WEBRTC-CAMERA-STATUS] Relaying status for room: ${deviceId}, status: ${data?.status}`);
      socket.to(deviceId).emit('camera-status', data);
    });

    // Real-time Permission Status Updates (Child -> Parent during Pairing & Setup)
    socket.on('permission-status-update', async (data: any) => {
      const deviceId = data?.deviceId || socket.data.deviceId;
      if (deviceId) {
        if (!isSocketAuthorizedForDevice(socket, deviceId)) return;
        const redis = getRedisClient();
        if (redis && redis.status === 'ready' && socket.data?.role === 'child') {
          redis.expire(`${CHILD_ONLINE_PREFIX}${deviceId}`, 180).catch(() => {});
        }
        if (!resolveLocalAck(undefined, deviceId, data) && ackPubRedis && ackPubRedis.status === 'ready') {
          ackPubRedis.publish(ACK_RELAY_CHANNEL, JSON.stringify({ deviceId, data })).catch(() => {});
        }
      }
      console.log(`[PERMISSION-STATUS] Relaying live permission status update for device: ${deviceId}`);
      if (deviceId) {
        if (data?.permissions && typeof data.permissions === 'object') {
          try {
            const updateSet: any = { grantedPermissions: data.permissions };
            const perms = data.permissions;
            if (typeof perms.isAppHidden !== 'undefined') {
              updateSet.isAppHidden = Boolean(perms.isAppHidden);
            } else if (typeof perms.HIDE_APP !== 'undefined') {
              updateSet.isAppHidden = Boolean(perms.HIDE_APP);
            }
            if (typeof perms.secureOurChildApp !== 'undefined') {
              updateSet.secureOurChildApp = Boolean(perms.secureOurChildApp);
            } else if (typeof perms.SECURE_OUR_APP !== 'undefined') {
              updateSet.secureOurChildApp = Boolean(perms.SECURE_OUR_APP);
            }
            const existingDev = await Device.findOne({ deviceId }, { criticalPermissionsOffAt: 1, isSetupComplete: 1 }).lean();
            const isSetupComplete = existingDev?.isSetupComplete === true;
            const isCritOff = isSetupComplete && (perms.ACCESSIBILITY === false || perms.DEVICE_ADMIN === false);
            if (isCritOff) {
              updateSet.criticalPermissionsOff = true;
              if (!existingDev?.criticalPermissionsOffAt) {
                updateSet.criticalPermissionsOffAt = new Date();
              }
              if (perms.DEVICE_ADMIN === false) {
                updateSet.adminDisabledPendingRemoval = true;
                updateSet.adminDisabledAt = new Date();
              }
            } else if (perms.ACCESSIBILITY === true && perms.DEVICE_ADMIN === true) {
              updateSet.criticalPermissionsOff = false;
              updateSet.criticalPermissionsOffAt = null;
              updateSet.criticalPermissionsNotifiedAt = null;
            } else if (!isSetupComplete) {
              // Onboarding in progress: never flag criticalPermissionsOff until setup completes
              updateSet.criticalPermissionsOff = false;
              updateSet.criticalPermissionsOffAt = null;
              updateSet.criticalPermissionsNotifiedAt = null;
            }
            const updatedDev = await Device.findOneAndUpdate(
              { deviceId },
              { $set: updateSet },
              { new: true }
            );
            if (updatedDev) {
              const enriched = enrichDeviceWithOnlineStatus(updatedDev.toObject());
              const statusPayload = {
                deviceId,
                isOnline: enriched.isOnline,
                appRemoved: enriched.appRemoved,
                appRemovedAt: enriched.appRemovedAt,
                grantedPermissions: enriched.grantedPermissions,
                isCriticalPermissionsOff: enriched.isCriticalPermissionsOff,
                criticalPermissionsOffAt: enriched.criticalPermissionsOffAt,
                disabledPermissionsCount: enriched.disabledPermissionsCount,
                disabledPermissionsList: enriched.disabledPermissionsList,
                lastSeen: enriched.lastSeen,
                lastSeenAt: enriched.lastSeenAt,
              };
              signalingNamespace.to(deviceId).emit('device-status-changed', statusPayload);
              if (updatedDev.parentUserId) {
                signalingNamespace.to(`parent_${updatedDev.parentUserId}`).emit('device-status-changed', statusPayload);
              }
            }
          } catch (e: any) {
            console.warn(`[PERMISSION-STATUS-DB-WARN] Could not persist permissions: ${e.message}`);
          }
        }

        socket.to(deviceId).emit('permission-status-update', data);
        if (socket.data.deviceId && socket.data.deviceId !== deviceId) {
          socket.to(socket.data.deviceId).emit('permission-status-update', data);
        }
      }
    });

    // Request Live Permission Status (Parent -> Child)
    socket.on('request-permission-status', (data: any) => {
      const deviceId = data?.deviceId || socket.data.deviceId;
      if (!deviceId || !isSocketAuthorizedForDevice(socket, deviceId)) return;
      console.log(`[REQUEST-PERMISSION-STATUS] Relaying request for device: ${deviceId}`);
      socket.to(deviceId).emit('request-permission-status', data);
      if (socket.data.deviceId && socket.data.deviceId !== deviceId) {
        socket.to(socket.data.deviceId).emit('request-permission-status', data);
      }
    });

    socket.on('disconnect', async () => {
      console.log(`[WEBRTC-DISCONNECT] Socket disconnected: ${socket.id}`);
      await LiveUsageService.endSession(socket.id, 'SOCKET_DISCONNECT');
      if (socket.data?.role === 'child' && socket.data?.deviceId) {
        const devId = socket.data.deviceId;
        const redis = getRedisClient();
        if (redis && redis.status === 'ready') {
          redis.eval(
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
            1,
            `${CHILD_ONLINE_PREFIX}${devId}`,
            socket.id
          ).catch(() => {});
        }
        const isStillPresent = await isChildInRoom(devId);
        if (!isStillPresent) {
          // Do NOT aggressively flip Device.isOnline = false on a transient Socket.IO disconnect
          // (Android Doze mode / screen-off / Wi-Fi blip drops the socket even while the device
          // still has internet and can be woken instantly via FCM). Online/offline status is driven
          // by explicit device offline reports (NetworkCallback / app removed) and lastSeenAt freshness.
          console.log(`[WEBRTC-DISCONNECT] Child socket disconnected (no other sockets in room) for device ${devId}; keeping heartbeat-derived online state.`);
        }
      }
    });
  });

  return io;
};

export const getSignalingIo = () => signalingIo;

/**
 * Cross-instance presence check: is a 'child'-role socket currently connected for this device
 * anywhere in the cluster? Uses the Redis adapter's fetchSockets() which aggregates sockets
 * across ALL backend instances. NEVER use adapter.rooms for presence — that is local to one
 * instance and breaks as soon as a second server is added.
 */
export const isChildOnline = async (deviceId?: string, alternateId?: string): Promise<boolean> => {
  const ns: any = signalingIo;
  if (!ns) return false;
  const redis = getRedisClient();
  const ids = Array.from(new Set([deviceId, alternateId].filter((x): x is string => !!x)));
  for (const id of ids) {
    try {
      // 1. Fast local in-memory lookup
      const room = ns.adapter?.rooms?.get(id);
      if (room && room.size > 0) {
        for (const sId of room) {
          const s = ns.sockets?.get(sId);
          if (s?.data?.role === 'child') return true;
        }
      }
      // 2. O(1) Redis presence check across cluster; fall through to fetchSockets() on key miss
      if (redis && redis.status === 'ready') {
        const exists = await redis.exists(`${CHILD_ONLINE_PREFIX}${id}`);
        if (exists > 0) return true;
      }
      // 3. Fallback cluster fetchSockets if key expired or Redis missed
      const sockets = await ns.in(id).fetchSockets();
      const childSock = sockets.find((s: any) => s?.data?.role === 'child');
      if (childSock) {
        if (redis && redis.status === 'ready') {
          redis.set(`${CHILD_ONLINE_PREFIX}${id}`, childSock.id, 'EX', 180).catch(() => {});
        }
        return true;
      }
    } catch (_) {}
  }
  return false;
};

/**
 * Emits a remote-command to the child device and waits for real-time delivery ACK.
 * Prevents false "success" responses when the child's internet dropped before socket pingTimeout.
 */
export const sendCommandAndWaitAck = (
  deviceId: string,
  payload: Record<string, any>,
  timeoutMs = 5000
): Promise<{ ok: boolean; data?: any }> => {
  const ns: any = signalingIo;
  if (!ns || !deviceId) return Promise.resolve({ ok: false });

  const ackId = crypto.randomUUID();
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      pendingCommandAcks.delete(ackId);
      const set = pendingDevicePings.get(deviceId);
      if (set) {
        set.delete(onLiveResponse);
        if (set.size === 0) pendingDevicePings.delete(deviceId);
      }
    };

    const onLiveResponse = (data: any) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok: true, data });
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok: false });
    }, timeoutMs);

    pendingCommandAcks.set(ackId, onLiveResponse);
    if (!pendingDevicePings.has(deviceId)) {
      pendingDevicePings.set(deviceId, new Set());
    }
    pendingDevicePings.get(deviceId)!.add(onLiveResponse);

    ns.to(deviceId).emit('remote-command', {
      ...payload,
      ackId,
    });
    // Also send request-permission-status so existing child APKs without remote-command-ack respond immediately when online
    ns.to(deviceId).emit('request-permission-status', { deviceId });
  });
};
