import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CertificatesService } from './certificates.service';
import { CertificatesController } from './certificates.controller';
import { CertificatePdfService } from './certificate-pdf.service';
import { CertificateStorageService } from './certificate-storage.service';
import { Certificate } from './certificate.entity';
import { Enrollment } from '../enrollments/enrollment.entity';
import { Progress } from '../progress/progress.entity';
import { CourseModule } from '../courses/course-module.entity';
import { Lesson } from '../courses/lesson.entity';
import { StellarModule } from '../stellar/stellar.module';
import { JobsModule } from '../jobs/jobs.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Certificate, Enrollment, Progress, CourseModule, Lesson]),
    StellarModule,
    JobsModule,
  ],
  providers: [CertificatesService, CertificatePdfService, CertificateStorageService],
  controllers: [CertificatesController],
  exports: [CertificatesService],
})
export class CertificatesModule {}