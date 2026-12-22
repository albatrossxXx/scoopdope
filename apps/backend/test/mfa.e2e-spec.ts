import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as request from 'supertest';
import { authenticator } from 'otplib';

import { AppModule } from '../src/app.module';
import { User } from '../src/users/entities/user.entity';

describe('MFA (e2e)', () => {
  let app: INestApplication;
  let userRepository: Repository<User>;

  const uniqueEmail = (prefix: string) =>
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;

  const password = 'Test-password-123!';

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();

    userRepository = moduleFixture.get<Repository<User>>(
      getRepositoryToken(User),
    );
  });

  afterAll(async () => {
    await app.close();
  });

  async function registerUser(email: string): Promise<{ accessToken: string; userId: string }> {
    const res = await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password })
      .expect(201);

    return {
      accessToken: res.body.accessToken ?? res.body.access_token,
      userId: res.body.user?.id ?? res.body.id,
    };
  }

  async function login(email: string, pass: string) {
    return request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password: pass });
  }

  async function enrollMfa(accessToken: string): Promise<{ secret: string }> {
    const res = await request(app.getHttpServer())
      .post('/mfa/enable')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);

    const secret = res.body.secret ?? res.body.mfaSecret;
    expect(secret).toBeDefined();
    expect(res.body.qrCode ?? res.body.qrCodeUrl ?? res.body.otpauthUrl).toBeDefined();

    return { secret };
  }

  async function verifyMfaEnrollment(accessToken: string, secret: string) {
    const code = authenticator.generate(secret);
    return request(app.getHttpServer())
      .post('/mfa/verify')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ code });
  }

  describe('1. Enroll', () => {
    it('enables MFA, returns QR code and secret, and activates MFA after verifying a correct TOTP code', async () => {
      const email = uniqueEmail('mfa-enroll');
      const { accessToken, userId } = await registerUser(email);

      const { secret } = await enrollMfa(accessToken);

      const verifyRes = await verifyMfaEnrollment(accessToken, secret);
      expect([200, 201]).toContain(verifyRes.status);

      const user = await userRepository.findOne({ where: { id: userId } });
      expect(user).toBeDefined();
      expect((user as any).mfaEnabled).toBe(true);
      expect((user as any).mfaSecret).toBeDefined();
    });
  });

  describe('2. Login with MFA', () => {
    it('challenges for TOTP and returns a JWT when the correct code is provided', async () => {
      const email = uniqueEmail('mfa-login');
      const { accessToken } = await registerUser(email);
      const { secret } = await enrollMfa(accessToken);
      await verifyMfaEnrollment(accessToken, secret).then((r) =>
        expect([200, 201]).toContain(r.status),
      );

      const challengeRes = await login(email, password);
      expect([200, 201, 401]).toContain(challengeRes.status);
      expect(challengeRes.body.mfaRequired ?? challengeRes.body.requiresMfa).toBe(true);
      expect(challengeRes.body.accessToken ?? challengeRes.body.access_token).toBeUndefined();

      const code = authenticator.generate(secret);
      const verifyRes = await request(app.getHttpServer())
        .post('/auth/mfa/verify')
        .send({ email, code });

      expect([200, 201]).toContain(verifyRes.status);
      expect(verifyRes.body.accessToken ?? verifyRes.body.access_token).toBeDefined();
    });
  });

  describe('3. Login with wrong TOTP', () => {
    it('returns 401 with error code mfa_invalid for an incorrect TOTP code', async () => {
      const email = uniqueEmail('mfa-wrong');
      const { accessToken } = await registerUser(email);
      const { secret } = await enrollMfa(accessToken);
      await verifyMfaEnrollment(accessToken, secret).then((r) =>
        expect([200, 201]).toContain(r.status),
      );

      const challengeRes = await login(email, password);
      expect(challengeRes.body.mfaRequired ?? challengeRes.body.requiresMfa).toBe(true);

      // Generate a valid code and then pick a different one to guarantee it's wrong.
      const validCode = authenticator.generate(secret);
      const wrongCode = validCode === '000000' ? '111111' : '000000';

      const verifyRes = await request(app.getHttpServer())
        .post('/auth/mfa/verify')
        .send({ email, code: wrongCode });

      expect(verifyRes.status).toBe(401);
      expect(verifyRes.body.code ?? verifyRes.body.errorCode ?? verifyRes.body.error).toBe(
        'mfa_invalid',
      );
    });
  });

  describe('4. Disable MFA', () => {
    it('disables MFA when the current TOTP is provided and clears MFA fields', async () => {
      const email = uniqueEmail('mfa-disable');
      const { accessToken, userId } = await registerUser(email);
      const { secret } = await enrollMfa(accessToken);
      await verifyMfaEnrollment(accessToken, secret).then((r) =>
        expect([200, 201]).toContain(r.status),
      );

      const code = authenticator.generate(secret);
      const disableRes = await request(app.getHttpServer())
        .post('/mfa/disable')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ code });

      expect([200, 201, 204]).toContain(disableRes.status);

      const user = await userRepository.findOne({ where: { id: userId } });
      expect(user).toBeDefined();
      expect((user as any).mfaEnabled).toBe(false);
      expect((user as any).mfaSecret).toBeNull();
    });
  });

  describe('5. Replay attack', () => {
    it('returns 401 when the same TOTP code is reused within the 30-second window', async () => {
      const email = uniqueEmail('mfa-replay');
      const { accessToken } = await registerUser(email);
      const { secret } = await enrollMfa(accessToken);
      await verifyMfaEnrollment(accessToken, secret).then((r) =>
        expect([200, 201]).toContain(r.status),
      );

      const challengeRes = await login(email, password);
      expect(challengeRes.body.mfaRequired ?? challengeRes.body.requiresMfa).toBe(true);

      const code = authenticator.generate(secret);

      const firstRes = await request(app.getHttpServer())
        .post('/auth/mfa/verify')
        .send({ email, code });
      expect([200, 201]).toContain(firstRes.status);

      const secondRes = await request(app.getHttpServer())
        .post('/auth/mfa/verify')
        .send({ email, code });
      expect(secondRes.status).toBe(401);
    });
  });
});