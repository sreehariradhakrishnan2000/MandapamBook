import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasTestDb } from '../../db-helpers.js';
import {
  type Harness,
  PASSWORD,
  createHarness,
  createUser,
  tokenFromEmail,
  uniqueEmail,
} from '../../auth-harness.js';

describe.skipIf(!hasTestDb)('security hardening', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());

  const post = (path: string, body: object) =>
    request(h.app).post(`/api/v1/auth${path}`).send(body);

  it('refuses real and unknown emails after the same number of wrong passwords', async () => {
    const attempts = async (email: string) => {
      const statuses: number[] = [];
      for (let i = 0; i < 7; i++) {
        statuses.push((await post('/login', { email, password: 'wrong-password-x' })).status);
      }
      return statuses;
    };
    const expected = [401, 401, 401, 401, 401, 429, 429];
    expect(await attempts((await createUser(h.db)).email)).toEqual(expected);
    expect(await attempts(uniqueEmail('nobody'))).toEqual(expected);
  });

  it('kills older reset links once the password has been reset', async () => {
    const { email } = await createUser(h.db);
    const link = async () => {
      await post('/password/forgot', { email });
      await h.container.directEmail.drain();
      return tokenFromEmail(h.email, email);
    };
    const older = await link();
    const newer = await link();
    const reset = (token: string) =>
      post('/password/reset', { token, password: 'a brand new long passphrase' });
    expect((await reset(newer)).status).toBe(200);
    expect((await reset(older)).status).toBe(400);
  });

  it('stops emailing an existing account after repeated sign-ups with its address', async () => {
    const { email } = await createUser(h.db);
    for (let i = 0; i < 5; i++) {
      const res = await post('/register', {
        email,
        password: PASSWORD,
        fullName: 'Someone Else',
        acceptTerms: true,
      });
      expect(res.status).toBe(202);
    }
    await h.container.directEmail.drain();
    expect(h.email.sent.filter((m) => m.to === email)).toHaveLength(3);
  });
});
