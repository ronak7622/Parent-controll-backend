import mongoose from 'mongoose';
import { Response, NextFunction } from 'express';
import { AuthRequest } from './auth';
import { Device } from '../models/Device';

/**
 * Ownership Middleware Guard
 * Ensures the authenticated parent (req.user.userId) actually owns the target deviceId.
 * Supports both string deviceId (e.g. "xiaomi_redmi_1234") and Mongo ObjectId (_id).
 */
export const verifyDeviceOwnership = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parentUserId = req.user?.userId;
    if (!parentUserId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const rawDeviceId = req.params.deviceId || req.query.deviceId || req.body?.deviceId;
    if (!rawDeviceId || typeof rawDeviceId !== 'string' || !rawDeviceId.trim()) {
      return res.status(400).json({ success: false, message: 'deviceId parameter is required' });
    }
    const deviceId = rawDeviceId.trim();

    const isObjId = mongoose.isValidObjectId(deviceId);
    const owned = await Device.exists({
      $or: [
        { deviceId },
        { pairingCode: deviceId },
        ...(isObjId ? [{ _id: deviceId }] : [])
      ],
      parentUserId
    });

    if (!owned) {
      return res.status(403).json({ success: false, message: 'Not authorized for this device' });
    }

    next();
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Single-Record Ownership Middleware Guard
 * Ensures the record identified by req.params.id belongs to a device owned by req.user.userId
 * (or directly carries parentUserId === req.user.userId). Prevents IDOR on :id routes.
 */
export const verifyRecordOwnership = (model: mongoose.Model<any>) => {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const parentUserId = req.user?.userId;
      if (!parentUserId) {
        return res.status(401).json({ success: false, message: 'Authentication required' });
      }

      const recordId = req.params.id;
      if (!recordId || !mongoose.isValidObjectId(recordId)) {
        return res.status(400).json({ success: false, message: 'Valid record id is required' });
      }

      const record: any = await model
        .findById(recordId)
        .select('deviceId parentUserId')
        .lean();

      if (!record) {
        return res.status(404).json({ success: false, message: 'Record not found' });
      }

      if (record.parentUserId) {
        if (String(record.parentUserId) !== String(parentUserId)) {
          return res.status(403).json({ success: false, message: 'Not authorized for this record' });
        }
        return next();
      }

      if (record.deviceId) {
        const owned = await Device.exists({
          deviceId: record.deviceId,
          parentUserId,
        });
        if (!owned) {
          return res.status(403).json({ success: false, message: 'Not authorized for this record' });
        }
        return next();
      }

      return res.status(403).json({ success: false, message: 'Not authorized for this record' });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  };
};
