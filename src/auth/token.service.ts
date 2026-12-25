import { Injectable, UnauthorizedException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { RefreshToken } from './entities/refresh-token.entity';
import { MailService } from '../mail/mail.service';

@Injectable()
export class TokenService {
  private readonly logger = new Logger(TokenService.name);

  constructor(
    @InjectRepository(RefreshToken)
    private readonly refreshTokenRepository: Repository<RefreshToken>,
    private readonly mailService: MailService,
  ) {}

  async generateRefreshToken(userId: string, familyId?: string): Promise<RefreshToken> {
    const token = this.refreshTokenRepository.create({
      token: randomUUID(),
      userId,
      familyId: familyId ?? randomUUID(),
      isUsed: false,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    return this.refreshTokenRepository.save(token);
  }

  async refreshTokens(tokenValue: string): Promise<RefreshToken> {
    const existing = await this.refreshTokenRepository.findOne({
      where: { token: tokenValue },
    });

    if (!existing) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    if (existing.isUsed) {
      await this.invalidateFamily(existing.familyId);
      this.logger.warn(
        `Refresh token replay detected for user ${existing.userId}, family ${existing.familyId}`,
      );
      await this.mailService.sendSecurityAlert(existing.userId, existing.familyId);
      throw new UnauthorizedException('Refresh token has already been used');
    }

    if (existing.expiresAt && existing.expiresAt.getTime() < Date.now()) {
      throw new UnauthorizedException('Refresh token has expired');
    }

    existing.isUsed = true;
    await this.refreshTokenRepository.save(existing);

    return this.generateRefreshToken(existing.userId, existing.familyId);
  }

  async invalidateFamily(familyId: string): Promise<void> {
    await this.refreshTokenRepository.update(
      { familyId },
      { isUsed: true },
    );
  }
}
