import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Cohort } from './cohort.entity';
import { CohortMember } from './cohort-member.entity';
import { CohortsService } from './cohorts.service';
import { CohortsController } from './cohorts.controller';
import { LiveSessionParticipant } from '../live-sessions/live-session-participant.entity';
import { LiveSession } from '../live-sessions/live-session.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Cohort,
      CohortMember,
      LiveSession,
      LiveSessionParticipant,
    ]),
  ],
  providers: [CohortsService],
  controllers: [CohortsController],
  exports: [CohortsService],
})
export class CohortsModule {}