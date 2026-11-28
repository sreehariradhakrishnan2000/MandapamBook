import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLogs, refreshTokens, users } from '../../../src/db/schema/index.js';
import { stepAt, totpCode } from '../../../src/lib/totp.js';
import { hasTestDb } from '../../db-helpers.js';
import { Client, type Harness, createHarness, createUser } from '../../auth-harness.js';

const TICKET_COOKIE = '__Host-mb_2fa';

/** A code for the step after the current one: still accepted (clock drift), never reused. */
const nextCode = (secret: string, ahead = 1) => totpCode(secret, stepAt(Date.now()) + ahead);
const nowCode = (secret: string) => totpCode(secret, stepAt(Date.now()));

describe.skipIf(!hasTestDb)('two-step sign-in for admins', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness({ env: { ADMIN_TWO_STEP: true } });
  });
  afterAll(async () => {
    await h?.close();
  });

  const verify = async (c: Client, code: string) => {
    const res = await c.send('post', '/api/v1/auth/two-step/verify', { code }, { csrf: true });
    if (res.status === 200) c.accessToken = (res.body as { accessToken: string }).accessToken;
    return res;
  };

  /** Signs an admin in for the first time and sets up the authenticator. */
  async function enrolledAdmin(role: 'ADMIN' | 'SUPER_ADMIN' = 'ADMIN') {
    const user = await createUser(h.db, role);
    const c = new Client(h.app);
    await c.login(user.email);
    const setup = await c.send('post', '/api/v1/auth/two-step/setup', {}, { csrf: true });
    const secret = (setup.body as { secret: string }).secret.replace(/\s/g, '');
    const usedCode = nowCode(secret);
    const done = await verify(c, usedCode);
    expect(done.status).toBe(200);
    c.accessToken = (done.body as { accessToken: string }).accessToken;
    return {
      user,
      secret,
      usedCode,
      client: c,
      recoveryCodes: (done.body as { recoveryCodes: string[] }).recoveryCodes,
    };
  }

  it('asks a new admin to set up an authenticator instead of signing them in', async () => {
    const user = await createUser(h.db, 'ADMIN');
    const c = new Client(h.app);
    const login = await c.login(user.email);
    expect(login.status).toBe(200);
    expect(login.body).toEqual({ twoStep: { setup: true } });
    expect(c.refreshCookie).toBeUndefined();
    expect(c.cookies.get(TICKET_COOKIE)).toBeTruthy();

    const setup = await c.send('post', '/api/v1/auth/two-step/setup', {}, { csrf: true });
    expect(setup.status).toBe(200);
    const body = setup.body as { secret: string; otpauthUrl: string; qrCode: string };
    expect(body.otpauthUrl).toMatch(/^otpauth:\/\/totp\/MandapamBook%3A/);
    expect(body.qrCode).toMatch(/^data:image\/png;base64,/);
    const secret = body.secret.replace(/\s/g, '');

    expect((await verify(c, '000000')).status).toBe(400);
    const done = await verify(c, nowCode(secret));
    expect(done.status).toBe(200);
    const session = done.body as { accessToken: string; recoveryCodes: string[] };
    expect(session.accessToken).toBeTruthy();
    expect(session.recoveryCodes).toHaveLength(10);
    expect(session.recoveryCodes[0]).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/);
    expect(c.refreshCookie).toBeTruthy();
    expect(c.cookies.get(TICKET_COOKIE)).toBeUndefined();

    const [row] = await h.db.select().from(users).where(eq(users.id, user.id));
    expect(row?.totpEnabledAt).toBeInstanceOf(Date);
    // Stored encrypted, never as the plain key.
    expect(row?.totpSecretEnc?.toString('utf8')).not.toContain(secret);
    expect(h.email.lastTo(user.email)?.subject).toMatch(/Two-step sign-in is on/);
    const [family] = await h.db
      .select()
      .from(refreshTokens)
      .where(and(eq(refreshTokens.userId, user.id), isNull(refreshTokens.revokedAt)));
    expect(family?.mfaAt).toBeInstanceOf(Date);
  });

  it('needs the code at every sign-in, and never accepts the same code twice', async () => {
    const { user, secret, usedCode } = await enrolledAdmin();
    const c = new Client(h.app);
    expect((await c.login(user.email)).body).toEqual({ twoStep: { setup: false } });
    // Setting up again is refused once two-step sign-in is on: the key never leaves again.
    expect((await c.send('post', '/api/v1/auth/two-step/setup', {}, { csrf: true })).status).toBe(
      409,
    );
    // The code used to set up was already used.
    expect((await verify(c, usedCode)).status).toBe(400);
    const fresh = nextCode(secret);
    expect((await verify(c, fresh)).status).toBe(200);

    const again = new Client(h.app);
    await again.login(user.email);
    expect((await verify(again, fresh)).status).toBe(400);
  });

  it('accepts each backup code once, and emails the admin when one is used', async () => {
    const { user, recoveryCodes } = await enrolledAdmin();
    const code = recoveryCodes[0]!;
    const c = new Client(h.app);
    await c.login(user.email);
    expect((await verify(c, code.toUpperCase())).status).toBe(200);
    expect(h.email.lastTo(user.email)?.subject).toMatch(/backup code was used/);

    const again = new Client(h.app);
    await again.login(user.email);
    expect((await verify(again, code)).status).toBe(400);

    const status = await c.send('get', '/api/v1/auth/two-step');
    expect(status.body).toEqual({ enabled: true, recoveryCodesLeft: 9 });
  });

  it('leaves customers and owners signing in with just their password', async () => {
    for (const role of ['CUSTOMER', 'OWNER'] as const) {
      const user = await createUser(h.db, role);
      const res = await new Client(h.app).login(user.email);
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('accessToken');
    }
  });

  it('refuses the second step without the ticket, or with an altered one', async () => {
    const c = new Client(h.app);
    expect((await verify(c, '123456')).status).toBe(401);

    const user = await createUser(h.db, 'ADMIN');
    const d = new Client(h.app);
    await d.login(user.email);
    const ticket = d.cookies.get(TICKET_COOKIE)!;
    // Encrypted: the browser can't even read whose sign-in it is.
    expect(Buffer.from(ticket, 'base64url').toString('latin1')).not.toContain(user.id);
    const bytes = Buffer.from(ticket, 'base64url');
    bytes.writeUInt8(bytes.readUInt8(bytes.length - 1) ^ 1, bytes.length - 1);
    d.cookies.set(TICKET_COOKIE, bytes.toString('base64url'));
    expect((await d.send('post', '/api/v1/auth/two-step/setup', {}, { csrf: true })).status).toBe(
      401,
    );
    d.cookies.set(TICKET_COOKIE, ticket);
    expect((await d.send('post', '/api/v1/auth/two-step/setup', {}, { csrf: true })).status).toBe(
      200,
    );
  });

  it('needs the CSRF token for the second step', async () => {
    const user = await createUser(h.db, 'ADMIN');
    const c = new Client(h.app);
    await c.login(user.email);
    const res = await c.send('post', '/api/v1/auth/two-step/verify', { code: '123456' });
    expect(res.status).toBe(403);
  });

  it('voids a pending ticket when the role changes in between', async () => {
    const user = await createUser(h.db, 'ADMIN');
    const c = new Client(h.app);
    await c.login(user.email);
    await h.db.update(users).set({ permissionsVersion: 99 }).where(eq(users.id, user.id));
    expect((await c.send('post', '/api/v1/auth/two-step/setup', {}, { csrf: true })).status).toBe(
      401,
    );
  });

  it('allows only a few wrong codes before asking the admin to wait', async () => {
    const { user } = await enrolledAdmin();
    const c = new Client(h.app);
    await c.login(user.email);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await verify(c, '000000')).status);
    expect(statuses.slice(0, 5)).toEqual([400, 400, 400, 400, 400]);
    expect(statuses[5]).toBe(429);
    const failures = await h.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, user.id), eq(auditLogs.action, 'auth.two_step_failed')));
    expect(failures.length).toBeGreaterThanOrEqual(5);
  });

  it('ends admin sessions that never passed two-step sign-in', async () => {
    const user = await createUser(h.db, 'ADMIN');
    // A session from before two-step sign-in existed (or from before a promotion).
    const old = await h.container.refreshTokens.issue(h.db, {
      userId: user.id,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const c = new Client(h.app);
    c.cookies.set('__Host-mb_rt', old.token);
    expect((await c.refresh()).status).toBe(401);
    const [row] = await h.db.select().from(refreshTokens).where(eq(refreshTokens.id, old.id));
    expect(row?.revokedReason).toBe('rotated');
    const live = await h.db
      .select()
      .from(refreshTokens)
      .where(and(eq(refreshTokens.familyId, old.familyId), isNull(refreshTokens.revokedAt)));
    expect(live).toHaveLength(0);
  });

  it('keeps a two-step session going across refreshes', async () => {
    const { client } = await enrolledAdmin();
    expect((await client.refresh()).status).toBe(200);
    expect((await client.refresh()).status).toBe(200);
  });

  it('renews backup codes only with a current authenticator code', async () => {
    const { client, secret, recoveryCodes } = await enrolledAdmin();
    const path = '/api/v1/auth/two-step/recovery-codes';
    expect((await client.send('post', path, { code: recoveryCodes[0]! })).status).toBe(400);
    const res = await client.send('post', path, { code: nextCode(secret) });
    expect(res.status).toBe(200);
    const fresh = (res.body as { recoveryCodes: string[] }).recoveryCodes;
    expect(fresh).toHaveLength(10);
    expect(fresh).not.toContain(recoveryCodes[1]);
  });

  describe('reset by a super admin', () => {
    it('turns it off, signs the admin out everywhere and tells them', async () => {
      const target = await enrolledAdmin();
      const boss = await enrolledAdmin('SUPER_ADMIN');
      const res = await boss.client.send(
        'post',
        `/api/v1/admin/users/${target.user.id}/two-step/reset`,
        {},
      );
      expect(res.status).toBe(204);
      expect(
        h.email.sent.some(
          (m) => m.to === target.user.email && /two-step sign-in was reset/.test(m.subject),
        ),
      ).toBe(true);
      expect((await target.client.refresh()).status).toBe(401);
      expect((await new Client(h.app).login(target.user.email)).body).toEqual({
        twoStep: { setup: true },
      });
    });

    it('is refused for ordinary admins and for your own account', async () => {
      const target = await enrolledAdmin();
      const admin = await enrolledAdmin('ADMIN');
      const path = (id: string) => `/api/v1/admin/users/${id}/two-step/reset`;
      expect((await admin.client.send('post', path(target.user.id), {})).status).toBe(403);
      const boss = await enrolledAdmin('SUPER_ADMIN');
      expect((await boss.client.send('post', path(boss.user.id), {})).status).toBe(403);
    });
  });
});
