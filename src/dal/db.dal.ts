import { Model, Document, FilterQuery, Query } from 'mongoose';
import { config } from '../config/env';

/**
 * Data Access Layer (DAL) Helper for MongoDB Sharding Readiness & Read/Write Splitting
 */

/**
 * Returns a Mongoose query with readPreference set to 'secondaryPreferred' when ENABLE_READ_REPLICAS=true.
 * Usage:
 * const docs = await getReadQuery(LocationLog).find({ deviceId, timestamp: { $gte: startDate } }).exec();
 */
export function getReadQuery<T extends Document>(model: Model<T>) {
  if (config.flags.enableReadReplicas) {
    return model.find().read('secondaryPreferred');
  }
  return model.find();
}

/**
 * Ensures query options target specific deviceId shard key explicitly
 */
export function buildShardFilter<T>(deviceId: string, extraFilter: FilterQuery<T> = {}): FilterQuery<T> {
  return {
    deviceId,
    ...extraFilter,
  };
}

/**
 * Safely clamps query pagination limit to prevent memory spikes on 10M scale reads
 */
export function clampPaginationLimit(rawLimit: any, maxLimit = 200, defaultLimit = 50): number {
  const parsed = parseInt(rawLimit, 10);
  if (isNaN(parsed) || parsed <= 0) return defaultLimit;
  return Math.min(parsed, maxLimit);
}

export interface PageParams {
  pageNum: number;
  limitNum: number;
  skip: number;
}

/**
 * Parses and clamps `page` and `limit` query parameters for uniform pagination across endpoints.
 */
export function parsePageParams(
  rawPage: any,
  rawLimit: any,
  maxLimit = 200,
  defaultLimit = 50,
): PageParams {
  const parsedPage = parseInt(rawPage as string, 10);
  const pageNum = !isNaN(parsedPage) && parsedPage > 0 ? parsedPage : 1;
  const limitNum = clampPaginationLimit(rawLimit, maxLimit, defaultLimit);
  return {
    pageNum,
    limitNum,
    skip: (pageNum - 1) * limitNum,
  };
}

/**
 * Builds consistent pagination metadata without breaking legacy top-level fields.
 */
export function buildPaginationMeta(pageNum: number, limitNum: number, total: number) {
  const totalPages = limitNum > 0 ? Math.max(1, Math.ceil(total / limitNum)) : 1;
  return {
    total,
    page: pageNum,
    limit: limitNum,
    totalPages,
    hasMore: pageNum * limitNum < total,
  };
}

export interface ParsedTimeCursor {
  date: Date;
  id?: string;
}

/**
 * Decodes a timestamp cursor string (`cursor` or `before`) for O(1) index-backed seeks.
 * Supports ISO timestamps or composite `<ISO>|<id>` strings.
 */
export function decodeTimeCursorParts(rawCursor: unknown): ParsedTimeCursor | null {
  if (typeof rawCursor !== 'string') return null;
  const trimmed = rawCursor.trim();
  if (!trimmed) return null;
  const [tsPart, idPart] = trimmed.includes('|') ? trimmed.split('|', 2) : [trimmed, undefined];
  const d = new Date(tsPart);
  if (isNaN(d.getTime())) return null;
  const cleanId = idPart && /^[a-fA-F0-9]{24}$/.test(idPart.trim()) ? idPart.trim() : undefined;
  return { date: d, id: cleanId };
}

export function decodeTimeCursor(rawCursor: unknown): Date | null {
  return decodeTimeCursorParts(rawCursor)?.date ?? null;
}

/**
 * Encodes the cursor token from the last returned document's sort field (+ `_id` tie-breaker).
 */
export function encodeTimeCursor(doc: any, field = 'timestamp'): string | null {
  const val = doc?.[field];
  if (!val) return null;
  const d = new Date(val);
  if (isNaN(d.getTime())) return null;
  const idStr = doc?._id ? String(doc._id) : '';
  return idStr ? `${d.toISOString()}|${idStr}` : d.toISOString();
}

/**
 * Clones a Mongo filter and narrows `[field] < cursorDate` (or `(field == cursorDate && _id < cursorId)`)
 * without clobbering existing bounds, preventing skipped records with identical timestamps at 10M+ scale.
 */
export function applyTimeCursorFilter<T>(
  baseFilter: FilterQuery<T>,
  cursorDate: Date | null,
  field = 'timestamp',
  cursorId?: string,
): FilterQuery<T> {
  if (!cursorDate) return baseFilter;
  if (cursorId) {
    const tieClause = {
      $or: [
        { [field]: { $lt: cursorDate } },
        { [field]: cursorDate, _id: { $lt: cursorId } },
      ],
    };
    return { $and: [baseFilter, tieClause] } as FilterQuery<T>;
  }
  const next: any = { ...baseFilter };
  const existing = next[field];
  if (existing && typeof existing === 'object' && !Array.isArray(existing) && !(existing instanceof Date)) {
    const existingLt = existing.$lt ? new Date(existing.$lt) : null;
    const minLt = existingLt && !isNaN(existingLt.getTime()) && existingLt < cursorDate ? existingLt : cursorDate;
    next[field] = { ...existing, $lt: minLt };
  } else {
    next[field] = { $lt: cursorDate };
  }
  return next;
}

export interface CursorPaginateOptions<T> {
  model: Model<T>;
  query: FilterQuery<T>;
  sortField?: string;
  cursorRaw?: unknown;
  pageRaw?: unknown;
  limitRaw?: unknown;
  maxLimit?: number;
  defaultLimit?: number;
  useReadReplica?: boolean;
  lean?: boolean;
}

export interface CursorPaginateResult<T> {
  docs: T[];
  pageNum: number;
  limitNum: number;
  hasMore: boolean;
  nextCursor: string | null;
  total?: number;
  totalPages?: number;
}

/**
 * Executes a 10M-scale query using O(1) cursor (`before`/`cursor`) seeks when provided,
 * falling back cleanly to `skip` only for legacy callers requesting `page > 1` without a cursor.
 * Skips `countDocuments` on subsequent pages (`cursor` or `page > 1`) to halve DB read load.
 */
export async function findWithCursorOrPage<T extends Document>({
  model,
  query,
  sortField = 'timestamp',
  cursorRaw,
  pageRaw,
  limitRaw,
  maxLimit = 200,
  defaultLimit = 50,
  useReadReplica = true,
  lean = false,
}: CursorPaginateOptions<T>): Promise<CursorPaginateResult<any>> {
  const { pageNum, limitNum, skip } = parsePageParams(pageRaw, limitRaw, maxLimit, defaultLimit);
  const cursorParts = decodeTimeCursorParts(cursorRaw);
  const cursorDate = cursorParts?.date ?? null;
  const effectiveQuery = cursorDate
    ? applyTimeCursorFilter(query, cursorDate, sortField, cursorParts?.id)
    : query;

  const baseFind = useReadReplica ? getReadQuery(model as Model<any>) : model.find();
  let q = (baseFind as Query<any, any>)
    .find(effectiveQuery)
    .sort({ [sortField]: -1, _id: -1 })
    .limit(limitNum + 1);

  if (!cursorDate && pageNum > 1) {
    q = q.skip(skip);
  }
  if (lean) {
    q = q.lean();
  }

  const shouldCount = !cursorDate && pageNum === 1;
  const [rawDocs, total] = await Promise.all([
    q.exec(),
    shouldCount ? model.countDocuments(query) : Promise.resolve(undefined),
  ]);

  const hasMore = rawDocs.length > limitNum;
  const docs = hasMore ? rawDocs.slice(0, limitNum) : rawDocs;
  const nextCursor = hasMore && docs.length > 0 ? encodeTimeCursor(docs[docs.length - 1], sortField) : null;
  const totalPages =
    typeof total === 'number' && limitNum > 0 ? Math.max(1, Math.ceil(total / limitNum)) : undefined;

  return {
    docs,
    pageNum,
    limitNum,
    hasMore,
    nextCursor,
    ...(typeof total === 'number' ? { total, totalPages } : {}),
  };
}

export function buildCursorPaginationMeta(result: CursorPaginateResult<any>) {
  return {
    ...(typeof result.total === 'number' ? { total: result.total, totalPages: result.totalPages } : {}),
    page: result.pageNum,
    limit: result.limitNum,
    hasMore: result.hasMore,
    nextCursor: result.nextCursor,
  };
}

