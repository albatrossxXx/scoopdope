import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import { TypeOrmModule } from '@nestjs/typeorm';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuthModule } from '../src/auth/auth.module';
import { UsersModule } from '../src/users/users.module';
import { User } from '../src/users/user.entity';
import { RefreshToken } from '../src/auth/refresh-token.entity';
import { PasswordResetToken } from '../src/auth/password-reset-token.entity';
import { SanitizationPipe } from '../src/common/pipes/sanitization.pipe';
import { RichHtmlSanitizer } from '../src/common/sanitizers/rich-html.sanitizer';
import { StripHtmlSanitizer } from '../src/common/sanitizers/strip-html.sanitizer';
import { CreatePostDto } from '../src/forums/dto/create-post.dto';
import { CreateReplyDto } from '../src/forums/dto/create-reply.dto';
import { CreateNoteDto } from '../src/notes/note.dto';

describe('Input Sanitization (E2E)', () => {
  let app: INestApplication;
  let userRepo: Repository<User>;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          entities: [User, RefreshToken, PasswordResetToken],
          synchronize: true,
          dropSchema: true,
        }),
        AuthModule,
        UsersModule,
      ],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
      new SanitizationPipe(),
    );
    await app.init();

    userRepo = moduleFixture.get<Repository<User>>(getRepositoryToken(User));
  });

  afterAll(async () => {
    await app.close();
  });

  it('should strip HTML tags and trim whitespace from bio', async () => {
    // 1. Create a user
    const email = 'sanitization@example.com';
    const password = 'password123';
    await request(app.getHttpServer())
      .post('/v1/auth/register')
      .send({ email, password })
      .expect(201);

    const user = await userRepo.findOne({ where: { email } });
    await userRepo.save({ ...user!, isVerified: true });

    // 2. Login
    const loginResp = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .send({ email, password })
      .expect(201);
    const token = loginResp.body.access_token;

    // 3. Update profile with malicious input
    const maliciousBio = '  Check this <script>alert("xss")</script> out! <b>Bold</b> and <i>Italic</i>.  ';
    const expectedBio = 'Check this  out! Bold and Italic.';

    const updateResp = await request(app.getHttpServer())
      .patch(`/v1/users/${user!.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ bio: maliciousBio })
      .expect(200);

    // 4. Assert response is sanitized
    expect(updateResp.body.bio).toBe(expectedBio);

    // 5. Assert database is sanitized
    const updatedUser = await userRepo.findOne({ where: { email } });
    expect(updatedUser!.bio).toBe(expectedBio);
  });

  it('should trim username', async () => {
    const email = 'trim-test@example.com';
    const password = 'password123';
    await request(app.getHttpServer())
      .post('/v1/auth/register')
      .send({ email, password })
      .expect(201);

    const user = await userRepo.findOne({ where: { email } });
    await userRepo.save({ ...user!, isVerified: true });

    const loginResp = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .send({ email, password })
      .expect(201);
    const token = loginResp.body.access_token;

    const usernameWithSpaces = '  cooluser  ';
    const updateResp = await request(app.getHttpServer())
      .patch(`/v1/users/${user!.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ username: usernameWithSpaces })
      .expect(200);

    expect(updateResp.body.username).toBe('cooluser');
  });
});

describe('XSS Sanitization – Forum and Note DTOs', () => {
  const richSanitizer = new RichHtmlSanitizer();
  const stripSanitizer = new StripHtmlSanitizer();
  const pipe = new SanitizationPipe();

  // ── CreatePostDto ────────────────────────────────────────────────────────

  describe('CreatePostDto.content (rich HTML)', () => {
    it('strips <script> tags', async () => {
      const result = await pipe.transform(
        { title: 'Hello', content: '<p>Hello</p><script>alert(1)</script>' },
        { type: 'body', metatype: CreatePostDto, data: '' },
      );
      expect(result.content).not.toContain('<script');
      expect(result.content).toContain('<p>Hello</p>');
    });

    it('preserves allowed formatting tags', async () => {
      const html = '<p><b>Bold</b> and <i>italic</i></p><ul><li>item</li></ul><code>fn()</code>';
      const result = await pipe.transform(
        { title: 'T', content: html },
        { type: 'body', metatype: CreatePostDto, data: '' },
      );
      expect(result.content).toContain('<b>Bold</b>');
      expect(result.content).toContain('<i>italic</i>');
      expect(result.content).toContain('<ul>');
      expect(result.content).toContain('<code>fn()</code>');
    });

    it('strips onerror attributes from allowed tags', async () => {
      const result = await pipe.transform(
        { title: 'T', content: '<a href="https://ok.com" onerror="alert(1)">link</a>' },
        { type: 'body', metatype: CreatePostDto, data: '' },
      );
      expect(result.content).not.toContain('onerror');
      expect(result.content).toContain('href');
    });
  });

  describe('CreatePostDto.title (plain text)', () => {
    it('strips all HTML from title', async () => {
      const result = await pipe.transform(
        { title: '<b>Injected</b><script>evil()</script>', content: 'body' },
        { type: 'body', metatype: CreatePostDto, data: '' },
      );
      expect(result.title).not.toContain('<');
      expect(result.title).toContain('Injected');
    });
  });

  // ── CreateReplyDto ───────────────────────────────────────────────────────

  describe('CreateReplyDto.content (plain text)', () => {
    it('strips <script> tags from reply content', async () => {
      const result = await pipe.transform(
        { content: 'Answer<script>alert(1)</script>' },
        { type: 'body', metatype: CreateReplyDto, data: '' },
      );
      expect(result.content).not.toContain('<script');
      expect(result.content).toContain('Answer');
    });

    it('strips all HTML from reply', async () => {
      const result = await pipe.transform(
        { content: '<b>bold</b> text' },
        { type: 'body', metatype: CreateReplyDto, data: '' },
      );
      expect(result.content).not.toContain('<b>');
      expect(result.content).toContain('bold');
    });
  });

  // ── CreateNoteDto ────────────────────────────────────────────────────────

  describe('CreateNoteDto.content (plain text)', () => {
    it('strips <script> tags from note content before DB write', async () => {
      const result = await pipe.transform(
        { content: 'My note<script>alert(1)</script>' },
        { type: 'body', metatype: CreateNoteDto, data: '' },
      );
      expect(result.content).not.toContain('<script');
      expect(result.content).toContain('My note');
    });

    it('strips all HTML tags from note content', async () => {
      const result = await pipe.transform(
        { content: '<img src=x onerror=alert(1)>Notes' },
        { type: 'body', metatype: CreateNoteDto, data: '' },
      );
      expect(result.content).not.toMatch(/<img|onerror/i);
      expect(result.content).toContain('Notes');
    });
  });

  // ── Sanitizer unit assertions ────────────────────────────────────────────

  describe('RichHtmlSanitizer', () => {
    it('removes <script> and preserves <p>', () => {
      const out = richSanitizer.sanitize('<p>safe</p><script>alert(1)</script>');
      expect(out).not.toContain('<script');
      expect(out).toContain('<p>safe</p>');
    });

    it('allows <code> and <pre>', () => {
      expect(richSanitizer.sanitize('<pre><code>x = 1</code></pre>')).toBe(
        '<pre><code>x = 1</code></pre>',
      );
    });
  });

  describe('StripHtmlSanitizer', () => {
    it('strips all HTML', () => {
      const out = stripSanitizer.sanitize('<b>bold</b><script>evil()</script>');
      expect(out).not.toContain('<');
      expect(out).toContain('bold');
    });
  });
});
