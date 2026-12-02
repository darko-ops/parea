/**
 * A token presented at launch that resolves to nobody is never answered with a
 * new guest.
 *
 * The app keeps whatever `/api/session` hands back. When a lookup that failed
 * fell through to minting, a signed-in phone saved a guest token over its
 * account's, and its uploads were refused `sign_in_required` until the person
 * signed in again.
 */

import { PGlite } from '@electric-sql/pglite';
import { schema } from '@parea/core';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Db } from '@/db';

const headerBag = new Map<string, string>();
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => {}, getAll: () => [] }),
  headers: async () => ({ get: (name: string) => headerBag.get(name.toLowerCase()) ?? null }),
}));

// The database not answering, for the one lookup that decides who is asking.
let lookupFails = false;
vi.mock('@/sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/sessions')>();
  return {
    ...actual,
    resolveSession: (...args: Parameters<typeof actual.resolveSession>) =>
      lookupFails
        ? Promise.reject(new Error('connection terminated'))
        : actual.resolveSession(...args),
  };
});

const { __setDbForTests } = await import('@/db');
const { sign } = await import('@/auth/cookies');
const { actorToken } = await import('@/session');
const { startSession } = await import('@/sessions');
const { POST } = await import('../app/api/session/route');

const MIGRATIONS = fileURLToPath(new URL('../../../packages/core/drizzle', import.meta.url));
let db: Db;

beforeAll(async () => {
  db = drizzle(new PGlite(), { schema }) as unknown as Db;
  await migrate(db as never, { migrationsFolder: MIGRATIONS });
  __setDbForTests(db);
});

beforeEach(async () => {
  await db.execute(sql`truncate "actor", "session", "suspension" restart identity cascade`);
  headerBag.clear();
  lookupFails = false;
});

const launch = async (token?: string) => {
  if (token) headerBag.set('authorization', `Bearer ${token}`);
  const response = await POST(
    new Request('https://parea.test/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'ios' }),
    }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, string> };
};

const phoneWithSession = async () => {
  const [actor] = await db.insert(schema.actors).values({ kind: 'guest' }).returning();
  const session = await startSession(db, { actorId: actor!.id, kind: 'ios', method: 'guest' });
  return { actorId: actor!.id, sessionId: session.id, token: actorToken(actor!.id, session.id) };
};

const actorCount = async () => (await db.select().from(schema.actors)).length;

describe('a token presented at launch', () => {
  it('comes back as it went when its session is live', async () => {
    const phone = await phoneWithSession();
    const { status, body } = await launch(phone.token);
    expect(status).toBe(200);
    expect(body.actorToken).toBe(phone.token);
  });

  it('is not swapped for a guest when the database does not answer', async () => {
    const phone = await phoneWithSession();
    lookupFails = true;

    const { status, body } = await launch(phone.token);
    expect(status).toBe(503);
    expect(body.actorToken).toBeUndefined();
    expect(await actorCount()).toBe(1);
  });

  it('is told it was signed out when its session has ended', async () => {
    const phone = await phoneWithSession();
    await db
      .update(schema.sessions)
      .set({ revokedAt: new Date() })
      .where(eq(schema.sessions.id, phone.sessionId));

    const { status, body } = await launch(phone.token);
    expect(status).toBe(401);
    expect(body.error).toBe('signed_out');
    expect(await actorCount()).toBe(1);
  });

  it('gets no guest round a suspension when it predates sessions', async () => {
    const [actor] = await db.insert(schema.actors).values({ kind: 'guest' }).returning();
    await db.insert(schema.suspensions).values({ actorId: actor!.id, reason: 'test', suspendedBy: 'staff@test' });

    const { status, body } = await launch(sign(actor!.id));
    expect(status).not.toBe(201);
    expect(body.actorToken).toBeUndefined();
    expect(await actorCount()).toBe(1);
  });
});

describe('no token at all', () => {
  it('still gets a guest, as on a first contribution', async () => {
    const { status, body } = await launch();
    expect(status).toBe(201);
    expect(body.actorToken).toBeTruthy();
    expect(await actorCount()).toBe(1);
  });
});
