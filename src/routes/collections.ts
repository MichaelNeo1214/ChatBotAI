/**
 * Chat and document collections (Sections 10.2 and 15.2).
 *
 *   GET    /api/collections              every collection with its items
 *   POST   /api/collections              create (chat, document or mixed)
 *   GET    /api/collections/:id          one collection
 *   PATCH  /api/collections/:id          rename / describe / change kind
 *   DELETE /api/collections/:id          delete (items are not deleted)
 *   POST   /api/collections/:id/items    add a conversation, file or document
 *   DELETE /api/collections/:id/items/:itemId?itemType=conversation
 *
 * A collection is a user-level grouping, so every route is scoped to the
 * owner. Membership is validated on write and re-validated on read: an item
 * that was deleted or transferred simply stops appearing.
 */

import { Router } from 'express';
import type { Request } from 'express';
import {
  addCollectionItem,
  collectionItemDetail,
  createCollection,
  deleteCollection,
  getCollection,
  listCollectionItems,
  listCollections,
  removeCollectionItem,
  updateCollection,
  type CollectionItemRow,
} from '../db/repositories/collaboration.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';

export const collectionsRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 180,
  code: 'rate_limited',
  message: 'Too many collection requests. Please wait a moment.',
});

const ITEM_TYPES = ['conversation', 'document', 'file'] as const;
type ItemType = (typeof ITEM_TYPES)[number];

function requireUser(req: Request): string {
  const userId = req.userId;
  if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
  return userId;
}

function bodyOf(req: Request): Record<string, unknown> {
  const body = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

function optionalString(body: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest(`"${key}" must be a string when provided`);
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.length > max) throw badRequest(`"${key}" must be at most ${max} characters`);
  return trimmed;
}

function parseKind(value: unknown): 'chat' | 'document' | 'mixed' {
  if (value === undefined || value === null || value === '') return 'chat';
  if (value !== 'chat' && value !== 'document' && value !== 'mixed') {
    throw badRequest('"kind" must be "chat", "document" or "mixed"');
  }
  return value;
}

function parseItemType(value: unknown): ItemType {
  if (value === undefined || value === null || value === '') return 'conversation';
  if (typeof value !== 'string' || !(ITEM_TYPES as readonly string[]).includes(value)) {
    throw badRequest(`"itemType" must be one of ${ITEM_TYPES.join(', ')}`);
  }
  return value as ItemType;
}

interface HydratedItem {
  item_id: string;
  item_type: ItemType;
  added_at: string;
  title: string;
  subtitle: string;
}

function hydrate(collectionId: string, userId: string): HydratedItem[] {
  const items = listCollectionItems(collectionId);
  const hydrated: HydratedItem[] = [];
  for (const item of items) {
    const detail = collectionItemDetail(item.item_id, item.item_type as ItemType, userId);
    if (detail === undefined) continue;
    hydrated.push({
      item_id: item.item_id,
      item_type: item.item_type as ItemType,
      added_at: item.added_at,
      title: detail.title,
      subtitle: detail.subtitle,
    });
  }
  return hydrated;
}

function publicCollection(row: ReturnType<typeof createCollection>, userId: string) {
  const items = hydrate(row.id, userId);
  return { ...row, items, item_count: items.length };
}

collectionsRouter.get('/', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const collections = listCollections(userId).map((row) => publicCollection(row, userId));
    res.json({ collections, total: collections.length });
  } catch (error) {
    next(error);
  }
});

collectionsRouter.post('/', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const body = bodyOf(req);
    const name = optionalString(body, 'name', 120);
    if (name === undefined) throw badRequest('"name" is required');

    const collection = createCollection({
      userId,
      name,
      ...(optionalString(body, 'description', 2000) !== undefined
        ? { description: optionalString(body, 'description', 2000)! }
        : {}),
      kind: parseKind(body['kind']),
    });
    res.status(201).json({ collection: publicCollection(collection, userId) });
  } catch (error) {
    next(error);
  }
});

collectionsRouter.get('/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const collection = getCollection(req.params['id'] as string, userId);
    if (!collection) throw notFound('Collection not found');
    res.json({ collection: publicCollection(collection, userId) });
  } catch (error) {
    next(error);
  }
});

collectionsRouter.patch('/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    if (!getCollection(id, userId)) throw notFound('Collection not found');

    const body = bodyOf(req);
    const name = optionalString(body, 'name', 120);
    const description = optionalString(body, 'description', 2000);
    const fields: { name?: string; description?: string; kind?: 'chat' | 'document' | 'mixed' } = {};
    if (name !== undefined) fields.name = name;
    if (description !== undefined) fields.description = description;
    if (body['kind'] !== undefined) fields.kind = parseKind(body['kind']);
    if (Object.keys(fields).length === 0) throw badRequest('No recognized collection fields provided');

    updateCollection(id, userId, fields);
    res.json({ collection: publicCollection(getCollection(id, userId)!, userId) });
  } catch (error) {
    next(error);
  }
});

collectionsRouter.delete('/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    if (!deleteCollection(id, userId)) throw notFound('Collection not found');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

collectionsRouter.post('/:id/items', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    if (!getCollection(id, userId)) throw notFound('Collection not found');

    const body = bodyOf(req);
    const itemId = optionalString(body, 'itemId', 64);
    if (itemId === undefined) throw badRequest('"itemId" is required');
    const itemType = parseItemType(body['itemType']);

    if (collectionItemDetail(itemId, itemType, userId) === undefined) {
      throw notFound('That item does not exist or is not yours');
    }

    const added = addCollectionItem({ collectionId: id, itemId, itemType });
    res.status(added ? 201 : 200).json({
      added,
      collection: publicCollection(getCollection(id, userId)!, userId),
    });
  } catch (error) {
    next(error);
  }
});

collectionsRouter.delete('/:id/items/:itemId', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    if (!getCollection(id, userId)) throw notFound('Collection not found');

    const itemTypeParam = typeof req.query['itemType'] === 'string' ? req.query['itemType'] : undefined;
    const itemType = parseItemType(itemTypeParam);
    const itemId = req.params['itemId'] as string;

    const removed = removeCollectionItem({ collectionId: id, itemId, itemType });
    if (!removed) throw notFound('Item not found in this collection');
    res.json({ removed: true, collection: publicCollection(getCollection(id, userId)!, userId) });
  } catch (error) {
    next(error);
  }
});

/** Exported for the tests that assert the item-type union. */
export type { CollectionItemRow };
