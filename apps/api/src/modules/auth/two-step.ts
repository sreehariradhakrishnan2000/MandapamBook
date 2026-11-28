import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { and, count, eq, isNull, lt, or } from 'drizzle-orm';
import QRCode from 'qrcode';
import type { Role } from '@mandapambook/shared';
import type { Db } from '../../db/client.js';
import { mfaRecoveryCodes, users } from '../../db/schema/index.js';
import { errors } from '../../http/errors.js';
import type { RateLimiters } from '../../http/middleware/rate-limit.js';
import { hmacSha256 } from '../../lib/crypto.js';
import type { FieldCrypto } from '../../lib/field-crypto.js';
import { base32Encode, newTotpSecret, otpauthUrl, verifyTotp } from '../../lib/totp.js';
import type { AuditContext, AuditService } from '../audit/audit.service.js';

/** Roles that must pass two-step sign-in: they can see every customer and move money. */
export const TWO_STEP_ROLES: readonly Role[] = ['SUPER_ADMIN', 'ADMIN'];

const ISSUER = 'MandapamBook';
const RECOVERY_CODE_COUNT = 10;
const TICKET_TTL_MS = 10 * 60_000;
const TICKET_AAD = Buffer.from('mandapambook two-step ticket v1');

/**
 * Proof that the password (or Google) step passed, carried in an httpOnly cookie until
 * the authenticator code is entered. Encrypted, so the browser can neither read nor alter it; tied to the
 * user's permissions version, so a role change in between voids it.
 */
export interface TwoStepTicket {
  userId: string;
  permissionsVersion: number;
  rememberMe: boolean;
  /** Which account the first step used: a MandapamBook email and password, or Google. */
  method: 'mandapambook' | 'google';
  expiresAt: number;
}

export interface TwoStepPendingSignIn {
  twoStep: { setup: boolean };
  ticket: string;
}

export interface SetupInfo {
  /** For typing into the app by hand, in groups of four. */
  secret: string;
  otpauthUrl: string;
  /** PNG data URL of the QR code. */
  qrCode: string;
}

type UserRow = typeof users.$inferSelect;

export class TwoStepService {
  private readonly ticketKey: Buffer;
  private readonly codeKey: Buffer;

  constructor(
    private readonly db: Db,
    private readonly crypto: FieldCrypto,
    secret: Buffer,
    private readonly limiters: RateLimiters,
    private readonly audit: AuditService,
    /** Off only in tests that aren't about two-step sign-in; always on in production. */
    readonly enforced: boolean,
  ) {
    this.ticketKey = hmacSha256(secret, 'two-step-ticket');
    this.codeKey = hmacSha256(secret, 'two-step-recovery');
  }

  requiredFor(user: Pick<UserRow, 'role'>): boolean {
    return this.enforced && TWO_STEP_ROLES.includes(user.role);
  }

  pendingSignIn(
    user: UserRow,
    rememberMe: boolean,
    method: TwoStepTicket['method'],
  ): TwoStepPendingSignIn {
    const ticket: TwoStepTicket = {
      userId: user.id,
      permissionsVersion: user.permissionsVersion,
      rememberMe,
      method,
      expiresAt: Date.now() + TICKET_TTL_MS,
    };
    return { twoStep: { setup: user.totpEnabledAt === null }, ticket: this.seal(ticket) };
  }

  /** The user behind a ticket, if it is genuine, unexpired and still applies. */
  async open(sealed: string | undefined): Promise<{ user: UserRow; ticket: TwoStepTicket }> {
    const ticket = this.unseal(sealed);
    const expired = errors.unauthenticated(
      'Your sign-in step expired. Sign in again with your password.',
    );
    if (!ticket) throw expired;
    const [user] = await this.db.select().from(users).where(eq(users.id, ticket.userId));
    if (
      !user ||
      user.status === 'SUSPENDED' ||
      user.permissionsVersion !== ticket.permissionsVersion ||
      !this.requiredFor(user)
    ) {
      throw expired;
    }
    return { user, ticket };
  }

  /**
   * Starts (or restarts) setting up an authenticator app. Only before two-step sign-in is
   * on: once on, the secret never leaves the server again.
   */
  async beginSetup(user: UserRow): Promise<SetupInfo> {
    if (user.totpEnabledAt) {
      throw errors.conflict('TWO_STEP_ALREADY_ON', 'Two-step sign-in is already set up.');
    }
    const secret = newTotpSecret();
    await this.db
      .update(users)
      .set({
        totpSecretEnc: this.crypto.encrypt(secret, this.context(user.id)),
        totpLastStep: null,
      })
      .where(eq(users.id, user.id));
    const url = otpauthUrl(secret, user.email, ISSUER);
    return {
      secret: secret.replace(/(.{4})/g, '$1 ').trim(),
      otpauthUrl: url,
      qrCode: await QRCode.toDataURL(url, { errorCorrectionLevel: 'M', margin: 1, width: 240 }),
    };
  }

  /**
   * Checks the code typed at sign-in: a 6-digit authenticator code, or a backup code once
   * set up. The first good code during setup switches two-step sign-in on and returns the
   * backup codes, shown once.
   */
  async verify(
    user: UserRow,
    rawCode: string,
    ctx: AuditContext,
  ): Promise<{ recoveryCodes?: string[]; usedRecoveryCode?: boolean }> {
    await this.limiters.consume('twoStepPerUser', user.id);
    const code = rawCode.replace(/[\s-]/g, '').toLowerCase();

    if (/^\d{6}$/.test(code) && user.totpSecretEnc) {
      const step = verifyTotp(
        this.crypto.decrypt(user.totpSecretEnc, this.context(user.id)),
        code,
        Date.now(),
        user.totpLastStep,
      );
      // Claim the step atomically: two requests racing with the same code can't both pass.
      const claimed =
        step !== null &&
        (
          await this.db
            .update(users)
            .set({
              totpLastStep: step,
              ...(user.totpEnabledAt ? {} : { totpEnabledAt: new Date() }),
            })
            .where(
              and(
                eq(users.id, user.id),
                or(isNull(users.totpLastStep), lt(users.totpLastStep, step)),
              ),
            )
            .returning({ id: users.id })
        ).length === 1;
      if (claimed) {
        await this.limiters.reset('twoStepPerUser', user.id);
        if (user.totpEnabledAt) return {};
        const recoveryCodes = await this.replaceRecoveryCodes(user.id);
        await this.audit.record(
          {
            action: 'auth.two_step_enabled',
            entityType: 'user',
            entityId: user.id,
            actorId: user.id,
            actorRole: user.role,
          },
          ctx,
        );
        return { recoveryCodes };
      }
    } else if (/^[a-z2-7]{10}$/.test(code) && user.totpEnabledAt) {
      const [used] = await this.db
        .update(mfaRecoveryCodes)
        .set({ usedAt: new Date() })
        .where(
          and(
            eq(mfaRecoveryCodes.userId, user.id),
            eq(mfaRecoveryCodes.codeHash, this.hashCode(code)),
            isNull(mfaRecoveryCodes.usedAt),
          ),
        )
        .returning({ id: mfaRecoveryCodes.id });
      if (used) {
        await this.limiters.reset('twoStepPerUser', user.id);
        await this.audit.record(
          {
            action: 'auth.two_step_recovery_used',
            entityType: 'user',
            entityId: user.id,
            actorId: user.id,
            actorRole: user.role,
            after: { left: await this.recoveryCodesLeft(user.id) },
          },
          ctx,
        );
        return { usedRecoveryCode: true };
      }
    }

    await this.audit.record(
      {
        action: 'auth.two_step_failed',
        entityType: 'user',
        entityId: user.id,
        actorId: user.id,
        success: false,
      },
      ctx,
    );
    throw errors.badRequest('TWO_STEP_INVALID', 'That code didn’t work. Check it and try again.');
  }

  async status(userId: string): Promise<{ enabled: boolean; recoveryCodesLeft: number }> {
    const [user] = await this.db
      .select({ enabledAt: users.totpEnabledAt })
      .from(users)
      .where(eq(users.id, userId));
    return {
      enabled: Boolean(user?.enabledAt),
      recoveryCodesLeft: user?.enabledAt ? await this.recoveryCodesLeft(userId) : 0,
    };
  }

  /** New backup codes (the old ones stop working), after a current authenticator code. */
  async renewRecoveryCodes(userId: string, code: string, ctx: AuditContext): Promise<string[]> {
    const [user] = await this.db.select().from(users).where(eq(users.id, userId));
    if (!user?.totpEnabledAt) {
      throw errors.conflict('TWO_STEP_OFF', 'Two-step sign-in is not set up on this account.');
    }
    if (!/^\d{6}$/.test(code.replace(/\s/g, ''))) {
      throw errors.badRequest('TWO_STEP_INVALID', 'Enter the 6-digit code from your app.');
    }
    const result = await this.verify(user, code, ctx);
    if (result.usedRecoveryCode) throw new Error('unreachable: digits are never a backup code');
    const codes = await this.replaceRecoveryCodes(userId);
    await this.audit.record(
      {
        action: 'auth.two_step_codes_renewed',
        entityType: 'user',
        entityId: userId,
        actorId: userId,
        actorRole: user.role,
      },
      ctx,
    );
    return codes;
  }

  /** Turns two-step sign-in off for a user who lost their phone; they set it up again. */
  async reset(userId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ totpSecretEnc: null, totpEnabledAt: null, totpLastStep: null })
        .where(eq(users.id, userId));
      await tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, userId));
    });
  }

  private async replaceRecoveryCodes(userId: string): Promise<string[]> {
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () =>
      base32Encode(randomBytes(7)).slice(0, 10).toLowerCase(),
    );
    await this.db.transaction(async (tx) => {
      await tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, userId));
      await tx
        .insert(mfaRecoveryCodes)
        .values(codes.map((c) => ({ userId, codeHash: this.hashCode(c) })));
    });
    return codes.map((c) => `${c.slice(0, 5)}-${c.slice(5)}`);
  }

  private async recoveryCodesLeft(userId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(mfaRecoveryCodes)
      .where(and(eq(mfaRecoveryCodes.userId, userId), isNull(mfaRecoveryCodes.usedAt)));
    return row?.n ?? 0;
  }

  private hashCode(code: string): Buffer {
    return hmacSha256(this.codeKey, code);
  }

  /** Binds the ciphertext to this user and column, so it can't be moved to another row. */
  private context(userId: string): string {
    return `users:${userId}:totp_secret`;
  }

  /**
   * AES-256-GCM: the browser can neither read the ticket (who is signing in) nor alter it,
   * since any change fails the authentication tag.
   */
  private seal(ticket: TwoStepTicket): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.ticketKey, iv);
    cipher.setAAD(TICKET_AAD);
    const data = Buffer.concat([cipher.update(JSON.stringify(ticket), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
  }

  private unseal(sealed: string | undefined): TwoStepTicket | null {
    if (!sealed || sealed.length > 1000) return null;
    const blob = Buffer.from(sealed, 'base64url');
    if (blob.length < 29) return null;
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.ticketKey, blob.subarray(0, 12));
      decipher.setAAD(TICKET_AAD);
      decipher.setAuthTag(blob.subarray(12, 28));
      const json = Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]);
      const t = JSON.parse(json.toString('utf8')) as TwoStepTicket;
      return typeof t.expiresAt === 'number' && t.expiresAt > Date.now() ? t : null;
    } catch {
      return null;
    }
  }
}
