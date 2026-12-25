import { UnauthorizedException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { TokenService } from './token.service';
import { RefreshToken } from './entities/refresh-token.entity';
import { MailService } from '../mail/mail.service';

describe('TokenService refresh token rotation', () => {
  let service: TokenService;
  let refreshTokenRepository: any;
  let mailService: any;

  beforeEach(async () => {
    refreshTokenRepository = {
      findOne: jest.fn(),
      save: jest.fn(),
      update: jest.fn(),
      create: jest.fn((data) => data),
    };
    mailService = {
      sendSecurityAlert: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TokenService,
        { provide: getRepositoryToken(RefreshToken), useValue: refreshTokenRepository },
        { provide: MailService, useValue: mailService },
      ],
    }).compile();

    service = module.get<TokenService>(TokenService);
  });

  it('invalidates the entire token family when a used refresh token is replayed', async () => {
    const familyId = 'family-uuid-1';
    const usedToken = {
      id: 'token-1',
      token: 'used-refresh-token',
      familyId,
      isUsed: true,
      user: { id: 'user-1', email: 'user@example.com' },
    };

    refreshTokenRepository.findOne.mockResolvedValue(usedToken);

    await expect(service.refreshTokens('used-refresh-token')).rejects.toThrow(
      UnauthorizedException,
    );

    expect(refreshTokenRepository.update).toHaveBeenCalledWith(
      { familyId },
      expect.objectContaining({ isUsed: true }),
    );
    expect(mailService.sendSecurityAlert).toHaveBeenCalledWith(
      usedToken.user.email,
      expect.any(String),
    );
  });
});
