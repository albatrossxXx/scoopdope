import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, HttpStatus } from '@nestjs/common';
import * as request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../src/app.module';
import { MailService } from '../src/mail/mail.service';
import { ModerationDecision } from '../src/moderation/entities/moderation-decision.entity';
import { ModerationAppeal } from '../src/moderation/entities/moderation-appeal.entity';
import { Post } from '../src/posts/entities/post.entity';
import { User } from '../src/users/entities/user.entity';
import {
  createTestUser,
  createTestPost,
  createModerationDecision,
} from './fixtures/database';

describe('Moderation Appeals (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let mailService: { sendMail: jest.Mock };

  let author: User;
  let otherUser: User;
  let admin: User;
  let authorToken: string;
  let otherUserToken: string;
  let adminToken: string;

  const signIn = async (user: User): Promise<string> => {
    const response = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: user.email, password: 'Password123!' })
      .expect(HttpStatus.OK);

    return response.body.accessToken ?? response.body.access_token;
  };

  beforeAll(async () => {
    mailService = { sendMail: jest.fn().mockResolvedValue(undefined) };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(MailService)
      .useValue(mailService)
      .compile();

    app = moduleFixture.createNestApplication();
    await app.init();

    dataSource = app.get(DataSource);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(async () => {
    mailService.sendMail.mockClear();

    await dataSource.query(
      'TRUNCATE TABLE moderation_appeals, moderation_decisions, posts, users RESTART IDENTITY CASCADE',
    );

    author = await createTestUser(dataSource, {
      email: 'author@example.com',
      role: 'user',
    });
    otherUser = await createTestUser(dataSource, {
      email: 'other@example.com',
      role: 'user',
    });
    admin = await createTestUser(dataSource, {
      email: 'admin@example.com',
      role: 'admin',
    });

    authorToken = await signIn(author);
    otherUserToken = await signIn(otherUser);
    adminToken = await signIn(admin);
  });

  const seedRemovedPostWithDecision = async (): Promise<{
    post: Post;
    decision: ModerationDecision;
  }> => {
    const post = await createTestPost(dataSource, {
      authorId: author.id,
      title: 'Flagged post',
      content: 'Content that was flagged by moderation.',
      status: 'removed',
    });

    const decision = await createModerationDecision(dataSource, {
      postId: post.id,
      userId: author.id,
      moderatorId: admin.id,
      action: 'remove',
      reason: 'Violates community guidelines',
      status: 'active',
    });

    return { post, decision };
  };

  describe('Happy path: flag → appeal → approve → reinstate → notify', () => {
    it('reinstates the post and notifies the user when an appeal is approved', async () => {
      const { post, decision } = await seedRemovedPostWithDecision();

      const appealResponse = await request(app.getHttpServer())
        .post('/moderation/appeals')
        .set('Authorization', `Bearer ${authorToken}`)
        .send({
          decisionId: decision.id,
          reason: 'This was a mistake, my post does not violate any rules.',
        })
        .expect(HttpStatus.CREATED);

      const appealId = appealResponse.body.id;
      expect(appealId).toBeDefined();
      expect(appealResponse.body.status).toBe('pending');

      const reviewResponse = await request(app.getHttpServer())
        .patch(`/moderation/appeals/${appealId}/review`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          decision: 'approve',
          reviewNote: 'Appeal accepted, post reinstated.',
        })
        .expect(HttpStatus.OK);

      expect(reviewResponse.body.status).toBe('approved');

      const reinstatedPost = await dataSource
        .getRepository(Post)
        .findOne({ where: { id: post.id } });
      expect(reinstatedPost).not.toBeNull();
      expect(reinstatedPost!.status).not.toBe('removed');

      const appeal = await dataSource
        .getRepository(ModerationAppeal)
        .findOne({ where: { id: appealId } });
      expect(appeal).not.toBeNull();
      expect(appeal!.status).toBe('approved');

      expect(mailService.sendMail).toHaveBeenCalled();
      const notificationCall = mailService.sendMail.mock.calls.find(
        ([payload]) =>
          payload?.to === author.email ||
          (Array.isArray(payload?.to) && payload.to.includes(author.email)),
      );
      expect(notificationCall).toBeDefined();
    });
  });

  describe('Appeal rejected', () => {
    it('keeps the post removed and notifies the user with the reason', async () => {
      const { post, decision } = await seedRemovedPostWithDecision();

      const appealResponse = await request(app.getHttpServer())
        .post('/moderation/appeals')
        .set('Authorization', `Bearer ${authorToken}`)
        .send({
          decisionId: decision.id,
          reason: 'Please reconsider this decision.',
        })
        .expect(HttpStatus.CREATED);

      const appealId = appealResponse.body.id;

      const reviewResponse = await request(app.getHttpServer())
        .patch(`/moderation/appeals/${appealId}/review`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          decision: 'reject',
          reviewNote: 'The post clearly violates community guidelines.',
        })
        .expect(HttpStatus.OK);

      expect(reviewResponse.body.status).toBe('rejected');

      const stillRemovedPost = await dataSource
        .getRepository(Post)
        .findOne({ where: { id: post.id } });
      expect(stillRemovedPost).not.toBeNull();
      expect(stillRemovedPost!.status).toBe('removed');

      const appeal = await dataSource
        .getRepository(ModerationAppeal)
        .findOne({ where: { id: appealId } });
      expect(appeal).not.toBeNull();
      expect(appeal!.status).toBe('rejected');

      expect(mailService.sendMail).toHaveBeenCalled();
      const notificationCall = mailService.sendMail.mock.calls.find(
        ([payload]) =>
          payload?.to === author.email ||
          (Array.isArray(payload?.to) && payload.to.includes(author.email)),
      );
      expect(notificationCall).toBeDefined();

      const [payload] = notificationCall!;
      const serialized = JSON.stringify(payload);
      expect(serialized).toContain('The post clearly violates community guidelines.');
    });
  });

  describe('Duplicate appeal', () => {
    it('returns 409 when a user submits a second appeal for the same decision', async () => {
      const { decision } = await seedRemovedPostWithDecision();

      await request(app.getHttpServer())
        .post('/moderation/appeals')
        .set('Authorization', `Bearer ${authorToken}`)
        .send({
          decisionId: decision.id,
          reason: 'First appeal.',
        })
        .expect(HttpStatus.CREATED);

      await request(app.getHttpServer())
        .post('/moderation/appeals')
        .set('Authorization', `Bearer ${authorToken}`)
        .send({
          decisionId: decision.id,
          reason: 'Second appeal on the same decision.',
        })
        .expect(HttpStatus.CONFLICT);
    });
  });

  describe('Non-existent or unowned decision', () => {
    it('returns 403 when a user appeals a decision they do not own', async () => {
      const { decision } = await seedRemovedPostWithDecision();

      await request(app.getHttpServer())
        .post('/moderation/appeals')
        .set('Authorization', `Bearer ${otherUserToken}`)
        .send({
          decisionId: decision.id,
          reason: 'I do not own this decision.',
        })
        .expect(HttpStatus.FORBIDDEN);
    });

    it('returns 403 when a user appeals a non-existent decision', async () => {
      await request(app.getHttpServer())
        .post('/moderation/appeals')
        .set('Authorization', `Bearer ${authorToken}`)
        .send({
          decisionId: '00000000-0000-0000-0000-000000000000',
          reason: 'This decision does not exist.',
        })
        .expect(HttpStatus.FORBIDDEN);
    });
  });
});