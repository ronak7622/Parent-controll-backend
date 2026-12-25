import { Response, Request } from 'express';
import crypto from 'crypto';
import { AuthRequest } from '../middleware/auth';
import { ChildMessage, MessageCategory, MessageDirection } from '../models/ChildMessage';
import { Device } from '../models/Device';
import { getReadQuery } from '../dal/db.dal';
import { checkQuotaBlocked } from './ingest.controller';
import { encryptText, decryptText, encryptDeterministic, decryptDeterministic } from '../utils/crypto.utils';
import { uploadDirectBuffer, generatePresignedGetUrl, bulkDeleteMediaFromR2 } from '../services/r2.service';
import { getDayBounds, resolveTzOffsetMinutes } from '../utils/date.utils';

function getLocalDateString(ms: number): string {
  return new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
}

// Categorized once at ingest time so every later read/filter is free (no per-request regex scans).
const OTP_RE = /\b\d{4,8}\b.{0,20}\b(otp|one[- ]?time|verification code|passcode)\b|\b(otp|verification code)\b.{0,20}\b\d{4,8}\b/i;
const TXN_RE = /\b(debited|credited|withdrawn|deposited|a\/c|acct|account)\b.{0,40}\b(rs\.?|inr|₹)\s?\d|\b(rs\.?|inr|₹)\s?\d[\d,]*\.?\d*\b.{0,40}\b(debited|credited|spent|paid|withdrawn)\b|\bavailable balance\b|\btransaction (of|alert)\b/i;
const SUB_RE = /\b(subscribe|subscription|unsubscribe|jio|airtel|vodafone|vi|fashion factory|pantaloons|trends|myntra|amazon|flipkart|meesho|nykaa|zomato|swiggy|uber|ola|kotak|hdfc|icici|sbi|axis|pnb|paytm|phonepe|cred)\b/i;
const PROMO_RE = /\b(sale|offer|discount|cashback|coupon|deal|off on|limited time|unsubscribe|% off|recharge|credit card)\b/i;
const MISSED_CALL_RE = /\b(missed call|miss call|call alert|call available|called you|attempted to call|misscall|callal|contact)\b/i;

export function categorizeMessage(body: string, address?: string): MessageCategory {
  const text = (body || '').trim();
  const addr = (address || '').trim();

  // 1. Missed call alerts, call available alerts, contacts, unknown numbers MUST BE PERSONAL!
  if (MISSED_CALL_RE.test(text) || MISSED_CALL_RE.test(addr) || /callal|missed|misscall|calls/i.test(addr)) {
    return 'personal';
  }

  // 2. Alphanumeric Brand Sender IDs or RCS/RBM bot agents
  if (addr && (RegExp(/[a-zA-Z]/).test(addr) || addr.includes('@rbm.goog') || addr.includes('_agent'))) {
    return 'subscription';
  }

  // 3. Known brand subscription / promo keywords
  if (SUB_RE.test(text) || SUB_RE.test(addr) || PROMO_RE.test(text)) {
    return 'subscription';
  }

  return 'personal';
}

/**
 * Batch upsert of SMS/MMS from the child device. Idempotent on (deviceId, nativeId, isMms), so a
 * retried or overlapping upload never creates duplicates. Capped at 500/request like the other
 * high-volume ingest endpoints (notifications, YouTube).
 */
export const ingestMessages = async (req: Request, res: Response) => {
  try {
    const { deviceId, messages } = req.body;
    if (!deviceId || !Array.isArray(messages)) {
      return res.status(400).json({ success: false, message: 'deviceId and messages[] are required' });
    }

    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        uploadBlocked: true,
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    const validMessages = messages
      .filter((m: any) => m && m.nativeId && m.address && m.timestamp)
      .slice(0, 500);

    // Pre-check which (deviceId, nativeId, isMms) already exist so we never upload orphan/duplicate images to R2
    const existingKeys = new Set<string>();
    if (validMessages.length > 0) {
      const existingDocs = await ChildMessage.find({
        deviceId,
        $or: validMessages.map((m: any) => ({ nativeId: String(m.nativeId), isMms: !!m.isMms })),
      })
        .select('nativeId isMms')
        .lean();
      for (const doc of existingDocs as any[]) {
        existingKeys.add(`${doc.nativeId}::${!!doc.isMms}`);
      }
    }
    const seenInBatch = new Set<string>();
    const MAX_BATCH_DECODED_IMAGE_BYTES = 10 * 1024 * 1024;
    let totalDecodedImageBytes = 0;

    const ops: any[] = [];
    for (const m of validMessages) {
      const dedupeKey = `${String(m.nativeId)}::${!!m.isMms}`;
      if (existingKeys.has(dedupeKey) || seenInBatch.has(dedupeKey)) {
        continue;
      }
      seenInBatch.add(dedupeKey);
      const timestamp = new Date(m.timestamp);
      const rawBody = m.body ? String(m.body).slice(0, 4000) : '';
      const rawAddress = String(m.address).trim();
      // Ingest-time keyword and category matching runs on plaintext before encryption
      const category = categorizeMessage(rawBody, rawAddress);
      const encryptedBody = encryptText(rawBody, deviceId);
      const encryptedAddress = encryptDeterministic(rawAddress, deviceId);
      const encryptedContactName = m.contactName ? encryptText(String(m.contactName).slice(0, 200), deviceId) : undefined;

      let imageKey: string | undefined = undefined;
      let imageSizeBytes = 0;
      let contactPhotoKey: string | undefined = undefined;
      let contactPhotoSizeBytes = 0;

      if (m.imageBase64 && typeof m.imageBase64 === 'string' && (m.imageBase64.startsWith('data:image') || m.imageBase64.length > 200)) {
        try {
          const cleanB64 = m.imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
          const buf = Buffer.from(cleanB64, 'base64');
          if (buf.length > 0 && buf.length <= MAX_BATCH_DECODED_IMAGE_BYTES && totalDecodedImageBytes + buf.length <= MAX_BATCH_DECODED_IMAGE_BYTES) {
            totalDecodedImageBytes += buf.length;
            const msgHash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
            imageKey = await uploadDirectBuffer(buf, `messages/${deviceId}/${msgHash}.jpg`, 'image/jpeg');
            imageSizeBytes = buf.length;
          }
        } catch (e: any) {
          console.warn('[MSG-IMAGE] Upload error:', e.message);
        }
      }

      if (m.contactPhotoBase64 && typeof m.contactPhotoBase64 === 'string' && (m.contactPhotoBase64.startsWith('data:image') || m.contactPhotoBase64.length > 200)) {
        try {
          const cleanB64 = m.contactPhotoBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
          const buf = Buffer.from(cleanB64, 'base64');
          if (buf.length > 0 && buf.length <= MAX_BATCH_DECODED_IMAGE_BYTES && totalDecodedImageBytes + buf.length <= MAX_BATCH_DECODED_IMAGE_BYTES) {
            totalDecodedImageBytes += buf.length;
            const photoHash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
            contactPhotoKey = await uploadDirectBuffer(buf, `contact-photos/${deviceId}/${photoHash}.jpg`, 'image/jpeg');
            contactPhotoSizeBytes = buf.length;
          }
        } catch (e: any) {
          console.warn('[MSG-CONTACT-PHOTO] Upload error:', e.message);
        }
      }

      ops.push({
        updateOne: {
          filter: { deviceId, nativeId: String(m.nativeId), isMms: !!m.isMms },
          update: {
            $setOnInsert: {
              deviceId,
              nativeId: String(m.nativeId),
              address: encryptedAddress,
              contactName: encryptedContactName,
              direction: (m.direction === 'sent' ? 'sent' : 'received') as MessageDirection,
              isMms: !!m.isMms,
              body: encryptedBody,
              ...(imageKey ? { imageKey, imageSizeBytes } : {}),
              ...(contactPhotoKey ? { contactPhotoKey, contactPhotoSizeBytes } : {}),
              category,
              timestamp,
              date: (m.date && String(m.date).trim()) || getLocalDateString(timestamp.getTime()),
              isRead: false,
            },
          },
          upsert: true,
        },
      });
    }

    if (ops.length > 0) {
      await ChildMessage.bulkWrite(ops, { ordered: false });
    }

    if (deviceId) await Device.findOneAndUpdate({ deviceId }, { $set: { lastMessageSyncTime: new Date() } });
    return res.json({ success: true, count: ops.length });
  } catch (error: any) {
    console.error('[MESSAGES] Ingest error:', error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Conversations for a device (one row per phone number), newest first - mirrors the Notification
 * Center app-list pattern.
 */
export const getConversations = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date, category, page, limit } = req.query;
    const limitNum = Math.min(500, Math.max(1, parseInt(String(limit || '500'), 10) || 500));
    const pageNum = Math.max(1, parseInt(String(page || '1'), 10) || 1);
    const skipNum = (pageNum - 1) * limitNum;

    const match: any = { deviceId };
    if (date && String(date).trim() && String(date).trim() !== 'all') {
      match.date = String(date).trim();
    }
    if (category && String(category).trim() !== 'all') {
      const cat = String(category).trim();
      // address and body are encrypted (enc:...) in MongoDB, so classify using the
      // ingest-time category field and restrict legacy regex fallback strictly to unencrypted rows.
      if (cat === 'subscription') {
        match.$or = [
          { category: 'subscription' },
          {
            $and: [
              { category: { $exists: false } },
              { address: { $not: /^enc:/ } },
              {
                $or: [
                  { address: { $regex: /[a-zA-Z]/ } },
                  { address: { $regex: /jio|airtel|fashion|flpkrt|amazon|zomato|swiggy|vodafone|vi|myntra|meesho|nykaa/i } },
                ],
              },
              { address: { $not: { $regex: /callal|missed|misscall|calls/i } } },
              { body: { $not: { $regex: /missed call|miss call|call alert|call available|called you/i } } },
            ],
          },
        ];
      } else if (cat === 'personal') {
        match.$or = [
          { category: 'personal' },
          {
            $and: [
              { category: { $exists: false } },
              { address: { $not: /^enc:/ } },
              {
                $or: [
                  { address: { $regex: /callal|missed|misscall|calls/i } },
                  { body: { $regex: /missed call|miss call|call alert|call available|called you/i } },
                ],
              },
            ],
          },
        ];
      } else {
        match.category = cat;
      }
    }

    const agg = await ChildMessage.aggregate([
      { $match: match },
      {
        $group: {
          _id: '$address',
          contactName: { $last: '$contactName' },
          contactPhotoBase64: { $last: '$contactPhotoBase64' },
          contactPhotoKey: { $last: '$contactPhotoKey' },
          totalCount: { $sum: 1 },
          unreadCount: { $sum: { $cond: [{ $eq: ['$isRead', false] }, 1, 0] } },
          lastMessageAt: { $max: '$timestamp' },
          lastBody: { $last: '$body' },
          lastIsMms: { $last: '$isMms' },
          lastDirection: { $last: '$direction' },
        },
      },
      { $sort: { lastMessageAt: -1 } },
      ...(skipNum > 0 ? [{ $skip: skipNum }] : []),
      { $limit: limitNum + 1 },
    ]);

    const hasMore = agg.length > limitNum;
    const pagedAgg = hasMore ? agg.slice(0, limitNum) : agg;

    const dev = await Device.findOne({ deviceId }).select('lastMessageSyncTime');

    const conversations = await Promise.all(
      pagedAgg.map(async (a) => {
        const decBody = decryptText(a.lastBody, deviceId);
        const decAddress = decryptDeterministic(a._id, deviceId);
        const decContact = decryptText(a.contactName, deviceId);
        let photoUrl = a.contactPhotoBase64 || null;
        let legacyBase64 = a.contactPhotoBase64 || null;
        if (a.contactPhotoKey) {
          photoUrl = await generatePresignedGetUrl(a.contactPhotoKey, 900);
          legacyBase64 = null;
        }
        return {
          address: decAddress,
          contactName: decContact || null,
          contactPhotoBase64: legacyBase64,
          contactPhotoUrl: photoUrl,
          totalCount: a.totalCount,
          unreadCount: a.unreadCount,
          lastMessageAt: a.lastMessageAt,
          lastBody: a.lastIsMms && !decBody ? '📷 Photo' : decBody,
          lastDirection: a.lastDirection,
        };
      })
    );

    return res.json({
      success: true,
      conversations,
      page: pageNum,
      limit: limitNum,
      hasMore,
      lastSyncTime: dev?.lastMessageSyncTime || null,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Messages in one conversation (chronological thread view).
 * If date is omitted or empty, fetches all messages in the thread across all dates.
 */
export const getMessagesForConversation = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { address, date, category, limit, before } = req.query;
    if (!address) {
      return res.status(400).json({ success: false, message: 'address is required' });
    }

    const rawAddress = String(address).trim();
    const encAddress = encryptDeterministic(rawAddress, deviceId);
    const query: any = { deviceId, address: { $in: [rawAddress, encAddress] } };
    if (date && String(date).trim() && String(date).trim() !== 'all') {
      query.date = String(date).trim();
    }
    if (category && String(category).trim() !== 'all') {
      query.category = String(category).trim();
    }
    if (before && String(before).trim()) {
      const beforeDate = new Date(String(before).trim());
      if (!isNaN(beforeDate.getTime())) {
        query.timestamp = { $lt: beforeDate };
      }
    }

    const threadLimit = Math.min(2000, Math.max(1, parseInt(String(limit || '1000'), 10) || 1000));
    // Fetch most recent threadLimit + 1 messages cleanly, then reverse to preserve chronological order.
    const rawDescPlus = await getReadQuery(ChildMessage).find(query).sort({ timestamp: -1 }).limit(threadLimit + 1);
    const hasMore = rawDescPlus.length > threadLimit;
    const rawDesc = hasMore ? rawDescPlus.slice(0, threadLimit) : rawDescPlus;
    const messages = rawDesc.reverse();

    // Deduplicate in case existing database records have duplicate messages from millisecond timestamp mismatches
    const uniqueMessages: typeof messages = [];
    const seenMap = new Map<string, boolean>();

    for (const msg of messages) {
      const timeBucket = Math.floor(new Date(msg.timestamp).getTime() / 10000);
      const key = `${(msg.body || '').trim()}|${msg.direction}|${timeBucket}`;
      if (!seenMap.has(key)) {
        seenMap.set(key, true);
        uniqueMessages.push(msg);
      }
    }

    const decryptedMessages = await Promise.all(
      uniqueMessages.map(async (msg: any) => {
        const obj = msg.toObject ? msg.toObject() : { ...msg };
        obj.body = decryptText(obj.body, deviceId);
        obj.contactName = decryptText(obj.contactName, deviceId);
        obj.address = decryptDeterministic(obj.address, deviceId);
        if (obj.imageKey) {
          obj.imageUrl = await generatePresignedGetUrl(obj.imageKey, 900);
          delete obj.imageKey;
        }
        if (obj.contactPhotoKey) {
          obj.contactPhotoUrl = await generatePresignedGetUrl(obj.contactPhotoKey, 900);
          delete obj.contactPhotoKey;
        }
        return obj;
      })
    );

    return res.json({ success: true, messages: decryptedMessages, hasMore });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/** One message's full details; marks it read. */
export const getMessageDetail = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const message = await ChildMessage.findByIdAndUpdate(id, { $set: { isRead: true } }, { new: true });
    if (!message) return res.status(404).json({ success: false, message: 'Message not found' });
    const obj: any = message.toObject ? message.toObject() : message;
    obj.body = decryptText(obj.body, obj.deviceId);
    obj.contactName = decryptText(obj.contactName, obj.deviceId);
    obj.address = decryptDeterministic(obj.address, obj.deviceId);
    if (obj.imageKey) {
      obj.imageUrl = await generatePresignedGetUrl(obj.imageKey, 900);
      delete obj.imageKey;
    }
    if (obj.contactPhotoKey) {
      obj.contactPhotoUrl = await generatePresignedGetUrl(obj.contactPhotoKey, 900);
      delete obj.contactPhotoKey;
    }
    return res.json({ success: true, message: obj });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/** With address: that conversation only. Without: every unread message on the device. */
export const markAllMessagesRead = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { address } = req.query;
    const filter: any = { deviceId, isRead: false };
    if (address) {
      const rawAddress = String(address).trim();
      const encAddress = encryptDeterministic(rawAddress, deviceId);
      filter.address = { $in: [rawAddress, encAddress] };
    }
    const result = await ChildMessage.updateMany(filter, { $set: { isRead: true } });
    return res.json({ success: true, modifiedCount: result.modifiedCount });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const deleteMessage = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const msg = await ChildMessage.findById(id);
    if (msg) {
      const keysToDelete: string[] = [];
      if (msg.imageKey) keysToDelete.push(msg.imageKey);
      if (msg.contactPhotoKey) keysToDelete.push(msg.contactPhotoKey);
      if (keysToDelete.length > 0) {
        bulkDeleteMediaFromR2(keysToDelete).catch((e) => console.warn('[MSG-DELETE-R2] Error:', e.message));
      }
      await ChildMessage.findByIdAndDelete(id);
    }
    return res.json({ success: true, message: 'Message deleted' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/** With address: delete that conversation (optionally one day). Without: delete everything. */
export const deleteMessagesForDevice = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { address, date } = req.query;
    const query: any = { deviceId };
    if (address) {
      const addrStr = String(address).trim();
      const encAddr = encryptDeterministic(addrStr, deviceId);
      query.address = encAddr && encAddr !== addrStr ? { $in: [addrStr, encAddr] } : addrStr;
    }

    if (date && typeof date === 'string') {
      const bounds = getDayBounds(date, resolveTzOffsetMinutes(req));
      if (bounds) {
        query.$or = [
          { timestamp: { $gte: bounds.start, $lte: bounds.end } },
          { messageDate: { $gte: bounds.start, $lte: bounds.end } },
          { createdAt: { $gte: bounds.start, $lte: bounds.end } }
        ];
      } else {
        query.date = date;
      }

      await Device.findOneAndUpdate(
        { deviceId },
        {
          $addToSet: { clearedSmsDates: date },
          $set: { lastSmsClearedAt: new Date() }
        }
      );
    }

    const msgsWithMedia = await ChildMessage.find({
      ...query,
      $or: [
        { imageKey: { $exists: true, $nin: [null, ''] } },
        { contactPhotoKey: { $exists: true, $nin: [null, ''] } },
      ],
    }).select('imageKey contactPhotoKey imageFileSizeBytes contactPhotoFileSizeBytes');
    const keysToDelete: string[] = [];
    let mediaBytes = 0;
    for (const m of msgsWithMedia) {
      if (m.imageKey) keysToDelete.push(m.imageKey);
      if (m.contactPhotoKey) keysToDelete.push(m.contactPhotoKey);
      mediaBytes += ((m as any).imageFileSizeBytes || 0) + ((m as any).contactPhotoFileSizeBytes || 0);
    }
    if (keysToDelete.length > 0) {
      bulkDeleteMediaFromR2(keysToDelete).catch((e) => console.warn('[MSG-DELETE-ALL-R2] Error:', e.message));
    }

    const result = await ChildMessage.deleteMany(query);
    const freedBytes = (result.deletedCount || 0) * 300 + mediaBytes;
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};
