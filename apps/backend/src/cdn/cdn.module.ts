import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { CdnAsset } from './cdn-asset.entity';
import { CdnService } from './cdn.service';
import { CdnController } from './cdn.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([CdnAsset]),
    ConfigModule,
    EventEmitterModule,
  ],
  providers: [CdnService],
  controllers: [CdnController],
  exports: [CdnService],
})
export class CdnModule {}