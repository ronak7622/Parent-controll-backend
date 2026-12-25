import { Request, Response } from 'express';
import { InternetLog } from '../models/internet-log.model';
import { getReadQuery, findWithCursorOrPage, buildCursorPaginationMeta } from '../dal/db.dal';
import { Device } from '../models/Device';
import { checkQuotaBlocked } from './ingest.controller';
import { encryptText, decryptText } from '../utils/crypto.utils';
import { getDayBounds, resolveTzOffsetMinutes } from '../utils/date.utils';

// Helper function to format bytes to human readable string (KB, MB, GB)
const formatBytes = (bytes: number): string => {
  if (!bytes || bytes <= 0) return '0 KB';
  const k = 1024;
  if (bytes < k * k) {
    const kb = Math.round(bytes / k);
    return `${kb} KB`;
  } else if (bytes < k * k * k) {
    const mb = (bytes / (k * k)).toFixed(2);
    return `${mb} MB`;
  } else {
    const gb = (bytes / (k * k * k)).toFixed(2);
    return `${gb} GB`;
  }
};

// Ingest Mobile Data / Internet session log from child app
export const ingestInternetLog = async (req: Request, res: Response) => {
  try {
    const {
      deviceId,
      eventType,
      sessionId,
      bytesUsed,
      simCarrier,
      simCount,
      locationAddress,
      latitude,
      longitude,
      statusReason,
      timestamp,
    } = req.body;

    if (!deviceId || !eventType) {
      return res.status(400).json({ success: false, message: 'deviceId and eventType are required' });
    }

    const isBatchInternal = Boolean((req as any).__internalBatchCall);
    if (!isBatchInternal && await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        uploadBlocked: true,
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    const eventDate = timestamp ? new Date(timestamp) : new Date();
    const encLat = latitude != null ? encryptText(String(latitude), deviceId) : null;
    const encLng = longitude != null ? encryptText(String(longitude), deviceId) : null;
    const encAddress = locationAddress ? encryptText(String(locationAddress), deviceId) : '';

    if (eventType === 'DATA_CONNECTED' || eventType === 'DATA_ON') {
      let logEntry = null;
      if (sessionId) {
        logEntry = await InternetLog.findOne({ deviceId, sessionId });
      }

      if (logEntry) {
        // Idempotent retry / update for this session
        if (typeof bytesUsed === 'number' && bytesUsed > 0) {
          const total = Math.max(logEntry.bytesUsed || 0, bytesUsed);
          logEntry.bytesUsed = total;
          logEntry.dataUsageText = formatBytes(total);
        }
        if (simCarrier && (!logEntry.simCarrier || logEntry.simCarrier === 'Cellular Data')) {
          logEntry.simCarrier = simCarrier;
        }
        if (locationAddress) logEntry.locationAddress = encAddress;
        if (latitude != null) logEntry.latitude = encLat;
        if (longitude != null) logEntry.longitude = encLng;
        await logEntry.save();
      } else {
        const numBytes = typeof bytesUsed === 'number' ? bytesUsed : 0;
        logEntry = new InternetLog({
          deviceId,
          eventType,
          sessionId: sessionId || '',
          startTime: eventDate,
          endTime: null,
          durationSeconds: 0,
          bytesUsed: numBytes,
          dataUsageText: formatBytes(numBytes),
          isCurrentlyConnected: true,
          simCarrier: simCarrier || 'Cellular Data',
          simCount: simCount || 1,
          locationAddress: encAddress,
          statusReason: statusReason || '',
          latitude: encLat,
          longitude: encLng,
          timestamp: eventDate,
        });
        await logEntry.save();
      }

      // Close any previous open session(s) for this device (different sessionId or older).
      const staleOpenSessions = await InternetLog.find({
        deviceId,
        isCurrentlyConnected: true,
        _id: { $ne: logEntry._id },
      });
      for (const openSess of staleOpenSessions) {
        const start = openSess.startTime ? new Date(openSess.startTime) : new Date(openSess.timestamp);
        const durationSec = Math.max(0, Math.floor((eventDate.getTime() - start.getTime()) / 1000));
        openSess.endTime = eventDate;
        openSess.durationSeconds = durationSec;
        openSess.isCurrentlyConnected = false;
        openSess.statusReason = 'Closed by next Data connection';
        await openSess.save();
      }

      return res.status(201).json({ success: true, message: 'Mobile Data session started', data: logEntry });
    } else if (eventType === 'DATA_DISCONNECTED' || eventType === 'DATA_OFF' || eventType === 'DATA_USAGE_UPDATE') {
      // 1. Primary: Find matching session by sessionId
      let activeSession = null;
      if (sessionId) {
        activeSession = await InternetLog.findOne({ deviceId, sessionId });
      }

      // 2. Fallback: Find currently open session for this device
      if (!activeSession) {
        activeSession = await InternetLog.findOne({ deviceId, isCurrentlyConnected: true }).sort({ timestamp: -1 });
      }

      // 3. Fallback: Find most recent session whose startTime <= eventDate
      if (!activeSession) {
        activeSession = await InternetLog.findOne({
          deviceId,
          eventType: { $in: ['DATA_CONNECTED', 'DATA_ON'] },
          startTime: { $lte: eventDate },
        }).sort({ startTime: -1 });
      }

      if (activeSession) {
        const startTime = activeSession.startTime ? new Date(activeSession.startTime) : new Date(activeSession.timestamp);
        const effectiveEndTime = eventDate.getTime() >= startTime.getTime() ? eventDate : startTime;
        const durationSec = Math.max(0, Math.floor((effectiveEndTime.getTime() - startTime.getTime()) / 1000));
        const totalBytes = Math.max(activeSession.bytesUsed || 0, typeof bytesUsed === 'number' ? bytesUsed : 0);

        activeSession.endTime = effectiveEndTime;
        activeSession.durationSeconds = durationSec;
        activeSession.bytesUsed = totalBytes;
        activeSession.dataUsageText = formatBytes(totalBytes);
        activeSession.isCurrentlyConnected = eventType === 'DATA_USAGE_UPDATE';
        if (locationAddress) activeSession.locationAddress = encAddress;
        if (latitude != null) activeSession.latitude = encLat;
        if (longitude != null) activeSession.longitude = encLng;
        if (simCarrier) activeSession.simCarrier = simCarrier;
        if (statusReason) activeSession.statusReason = statusReason;

        await activeSession.save();
        return res.status(200).json({ success: true, message: 'Mobile Data session updated', data: activeSession });
      } else {
        // Fallback: create standalone record
        const numBytes = typeof bytesUsed === 'number' ? bytesUsed : 0;
        const fallbackEntry = new InternetLog({
          deviceId,
          eventType,
          sessionId: sessionId || '',
          startTime: eventDate,
          endTime: eventDate,
          durationSeconds: 0,
          bytesUsed: numBytes,
          dataUsageText: formatBytes(numBytes),
          isCurrentlyConnected: false,
          simCarrier: simCarrier || 'Cellular Data',
          simCount: simCount || 1,
          locationAddress: encAddress,
          statusReason: statusReason || 'Offline fallback disconnect',
          latitude: encLat,
          longitude: encLng,
          timestamp: eventDate,
        });

        await fallbackEntry.save();
        return res.status(201).json({ success: true, message: 'Mobile Data session logged', data: fallbackEntry });
      }
    } else {
      return res.status(400).json({ success: false, message: 'Invalid eventType' });
    }
  } catch (error: any) {
    console.error('[INTERNET-LOG] Ingestion error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// Retrieve Internet history logs with date-wise calendar filtering & summary stats (100% parity with Wi-Fi)
export const getInternetHistory = async (req: Request, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date, page = 1, limit: limitQuery = 100, cursor, before } = req.query;

    const filter: any = { deviceId };

    if (date && typeof date === 'string') {
      const bounds = getDayBounds(date, resolveTzOffsetMinutes(req));
      if (bounds) {
        filter.timestamp = { $gte: bounds.start, $lte: bounds.end };
      }
    }

    const pageRes = await findWithCursorOrPage({
      model: InternetLog,
      query: filter,
      sortField: 'timestamp',
      cursorRaw: cursor || before,
      pageRaw: page,
      limitRaw: limitQuery,
      maxLimit: 200,
      defaultLimit: 100,
      useReadReplica: true,
    });
    const logs = pageRes.docs;

    const now = new Date();
    let totalBytesForDay = 0;
    let totalInternetDurationSeconds = 0;
    let simCarrierName = 'Cellular Data';
    let simCountNumber = 1;

    let morningBytes = 0, morningSeconds = 0, morningCount = 0;
    let afternoonBytes = 0, afternoonSeconds = 0, afternoonCount = 0;
    let nightBytes = 0, nightSeconds = 0, nightCount = 0;

    const formattedLogs = logs.map((log) => {
      const logObj = log.toObject();
      logObj.locationAddress = decryptText(logObj.locationAddress, deviceId);
      logObj.latitude = logObj.latitude != null ? (parseFloat(decryptText(String(logObj.latitude), deviceId)) || null) : null;
      logObj.longitude = logObj.longitude != null ? (parseFloat(decryptText(String(logObj.longitude), deviceId)) || null) : null;

      // Compute live duration if currently connected
      if (logObj.isCurrentlyConnected && logObj.startTime) {
        const start = new Date(logObj.startTime);
        logObj.durationSeconds = Math.max(0, Math.floor((now.getTime() - start.getTime()) / 1000));
      } else if (!logObj.isCurrentlyConnected && logObj.startTime && logObj.endTime && (!logObj.durationSeconds || logObj.durationSeconds === 0)) {
        const start = new Date(logObj.startTime);
        const end = new Date(logObj.endTime);
        const diff = Math.max(0, Math.floor((end.getTime() - start.getTime()) / 1000));
        if (diff > 0) {
          logObj.durationSeconds = diff;
        }
      }

      const bytes = logObj.bytesUsed || 0;
      const dur = logObj.durationSeconds || 0;

      if (logObj.eventType === 'DATA_CONNECTED' || logObj.eventType === 'DATA_ON' || dur > 0) {
        totalBytesForDay += bytes;
        totalInternetDurationSeconds += dur;
        if (logObj.simCarrier) simCarrierName = logObj.simCarrier;
        if (logObj.simCount) simCountNumber = logObj.simCount;

        const eventTime = logObj.startTime ? new Date(logObj.startTime) : new Date(logObj.timestamp);
        const tzOffsetMin = resolveTzOffsetMinutes(req);
        const hour = new Date(eventTime.getTime() + tzOffsetMin * 60_000).getUTCHours();

        if (hour >= 6 && hour < 12) {
          morningBytes += bytes;
          morningSeconds += dur;
          morningCount++;
        } else if (hour >= 12 && hour < 18) {
          afternoonBytes += bytes;
          afternoonSeconds += dur;
          afternoonCount++;
        } else {
          nightBytes += bytes;
          nightSeconds += dur;
          nightCount++;
        }
      }

      return logObj;
    });

    return res.status(200).json({
      success: true,
      count: formattedLogs.length,
      totalInternetDurationSeconds,
      summary: {
        totalBytes: totalBytesForDay,
        totalDataText: formatBytes(totalBytesForDay),
        totalOnlineSeconds: totalInternetDurationSeconds,
        simCarrier: simCarrierName,
        simCount: simCountNumber,
      },
      timeOfDayBreakup: {
        morningSeconds,
        morningBytes,
        morningDataText: formatBytes(morningBytes),
        morningCount,
        afternoonSeconds,
        afternoonBytes,
        afternoonDataText: formatBytes(afternoonBytes),
        afternoonCount,
        nightSeconds,
        nightBytes,
        nightDataText: formatBytes(nightBytes),
        nightCount,
      },
      data: formattedLogs,
      ...buildCursorPaginationMeta(pageRes),
    });
  } catch (error: any) {
    console.error('[INTERNET-LOG] Retrieval error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// Delete Internet history for a specific day
export const deleteInternetHistoryDay = async (req: Request, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date } = req.query;

    if (!date || typeof date !== 'string') {
      return res.status(400).json({ success: false, message: 'date parameter is required (YYYY-MM-DD)' });
    }

    const bounds = getDayBounds(date, resolveTzOffsetMinutes(req));
    if (!bounds) {
      return res.status(400).json({ success: false, message: 'Invalid date format' });
    }

    const result = await InternetLog.deleteMany({
      deviceId,
      $or: [
        { timestamp: { $gte: bounds.start, $lte: bounds.end } },
        { createdAt: { $gte: bounds.start, $lte: bounds.end } },
        { connectedAt: { $gte: bounds.start, $lte: bounds.end } },
      ]
    });

    const freedBytes = (result.deletedCount || 0) * 350;
    return res.status(200).json({
      success: true,
      message: `Deleted ${result.deletedCount} internet logs for date: ${date}`,
      deletedCount: result.deletedCount,
      freedBytes,
      bytesFreed: freedBytes,
    });
  } catch (error: any) {
    console.error('[INTERNET-LOG] Delete day error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// Delete ALL Internet history for a device
export const deleteInternetHistoryAll = async (req: Request, res: Response) => {
  try {
    const { deviceId } = req.params;

    const result = await InternetLog.deleteMany({ deviceId });

    const freedBytes = (result.deletedCount || 0) * 350;
    return res.status(200).json({
      success: true,
      message: `Deleted all ${result.deletedCount} internet logs for device`,
      deletedCount: result.deletedCount,
      freedBytes,
      bytesFreed: freedBytes,
    });
  } catch (error: any) {
    console.error('[INTERNET-LOG] Delete all error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// Delete an individual Internet log entry by ID
export const deleteInternetLogItem = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const deleted = await InternetLog.findByIdAndDelete(id);
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Internet log entry not found' });
    }

    return res.status(200).json({ success: true, message: 'Internet log entry deleted successfully' });
  } catch (error: any) {
    console.error('[INTERNET-LOG] Delete item error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ---------------------------------------------------------------------------
// Batch ingest (local-first sync). See wifi.controller.ts for rationale.
// ---------------------------------------------------------------------------
const makeNoopResInternet = (): any => {
  const r: any = {};
  r.status = () => r;
  r.json = () => r;
  r.send = () => r;
  return r;
};

export const ingestInternetLogsBatch = async (req: Request, res: Response) => {
  try {
    const { deviceId, events } = req.body;
    if (!deviceId || !Array.isArray(events)) {
      return res.status(400).json({ success: false, message: 'deviceId and events[] are required' });
    }

    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        uploadBlocked: true,
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }
    const MAX_BATCH = 500;
    const bounded = events.slice(0, MAX_BATCH);
    const sorted = [...bounded].sort((a: any, b: any) => ((a?.timestamp || 0) - (b?.timestamp || 0)));
    let processed = 0;
    for (const ev of sorted) {
      try {
        await ingestInternetLog({ body: { deviceId, ...ev }, __internalBatchCall: true } as any, makeNoopResInternet());
        processed++;
      } catch (e: any) {
        console.error('[INTERNET-BATCH] event error:', e?.message);
      }
    }
    return res.status(200).json({ success: true, processed, truncated: events.length > MAX_BATCH });
  } catch (error: any) {
    console.error('[INTERNET-BATCH] Ingestion error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};
