import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { UsersModule } from '../users/users.module';
import { MailModule } from '../mail/mail.module';
import { AuthService } from './auth.service';
import { TokenService } from './token.service';
import { MfaService } from './mfa.service';
import { OAuthService } from './oauth.service';
import { StellarAuthService } from './stellar-auth.service';
import { AuthController } from './auth.controller';
import { JwtStrategy } from './jwt.strategy';
import { JwtAuthGuard } from './jwt-auth.guard';
import { RolesGuard } from './roles.guard';
import { PasswordResetToken } from './password-reset-token.entity';
import { RefreshToken } from './refresh-token.entity';
import { ApiKey } from './api-key.entity';
import { AccountUnlockToken } from './account-unlock-token.entity';
import { IpFailureTracker } from './ip-failure-tracker.service';
import { EncryptionService } from '../common/encryption.service';
import { MfaEncryptionService } from './mfa-encryption.service';
import { ApiKeyStrategy } from './api-key.strategy';
import { ApiKeyAuthGuard } from './api-key-auth.guard';
import { AuditModule } from '../audit/audit.module';
import { GoogleStrategy } from './google.strategy';
import { SessionService } from './session.service';
import { MicrosoftStrategy } from './microsoft.strategy';
import { UserDeactivationModule } from '../user-deactivation/user-deactivation.module';

@Module({
  imports: [
    UsersModule,
    MailModule,
    PassportModule,
    AuditModule,
    UserDeactivationModule,
    ThrottlerModule.forRoot([
      {
        name: 'login',
        ttl: 60_000,
        limit: 5,
      },
    ]),
    TypeOrmModule.forFeature([PasswordResetToken, RefreshToken, ApiKey, AccountUnlockToken]),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('jwt.secret'),
        signOptions: { expiresIn: '15m' },
      }),
    }),
  ],
  providers: [
    AuthService,
    TokenService,
    SessionService,
    MfaService,
    MfaEncryptionService,
    OAuthService,
    StellarAuthService,
    JwtStrategy,
    JwtAuthGuard,
    RolesGuard,
    EncryptionService,
    IpFailureTracker,
    ApiKeyStrategy,
    ApiKeyAuthGuard,
    GoogleStrategy,
    MicrosoftStrategy,
  ],
  controllers: [AuthController],
  exports: [JwtModule, JwtAuthGuard, RolesGuard, ApiKeyAuthGuard, EncryptionService, IpFailureTracker],
})
export class AuthModule {}
