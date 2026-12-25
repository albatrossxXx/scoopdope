import { Injectable, Logger, NotFoundException, ForbiddenException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Not, IsNull } from 'typeorm';
import { Payout } from './payout.entity';
import { Enrollment } from '../enrollments/enrollment.entity';
import { Course } from '../courses/course.entity';
import { ConfigService } from '@nestjs/config';
import { KycService } from '../kyc/kyc.service';

export interface PaginatedPayouts {
  data: Payout[];
  total: number;
  page: number;
  limit: number;
}

@Injectable()
export class PayoutsService {
  private readonly logger = new Logger(PayoutsService.name);

  constructor(
    @InjectRepository(Payout)
    private payoutsRepository: Repository<Payout>,
    @InjectRepository(Enrollment)
    private enrollmentsRepository: Repository<Enrollment>,
    @InjectRepository(Course)
    private coursesRepository: Repository<Course>,
    private configService: ConfigService,
    private kycService: KycService,
  ) {}

  async calculatePayouts(startDate: Date, endDate: Date): Promise<Payout[]> {
    const platformFeePercent = this.configService.get<number>('PLATFORM_FEE_PERCENT', 20);

    const courses = await this.coursesRepository.find({
      where: { instructorId: Not(IsNull()) },
      relations: ['instructor'],
    });

    const completionCounts = await this.enrollmentsRepository
      .createQueryBuilder('enrollment')
      .select('enrollment.courseId', 'courseId')
      .addSelect('COUNT(enrollment.id)', 'count')
      .where('enrollment.completedAt BETWEEN :startDate AND :endDate', {
        startDate,
        endDate,
      })
      .groupBy('enrollment.courseId')
      .getRawMany<{ courseId: string; count: string }>();
    const completionCountByCourse = new Map(
      completionCounts.map(({ courseId, count }) => [courseId, Number(count)]),
    );

    const payouts: Payout[] = [];

    for (const course of courses) {
      if (!course.instructor) continue;

      const coursePrice = this.configService.get<number>(`COURSE_PRICE_${course.id}`, 0);
      const instructorId = course.instructor.id;
      const totalCompletions = completionCountByCourse.get(course.id) ?? 0;

      let offset = 0;
      let totalCompletions = 0;

      while (true) {
        let enrollments: Enrollment[];
        try {
          enrollments = await this.enrollmentsRepository.find({
            where: {
              courseId: course.id,
              completedAt: Between(startDate, endDate),
            },
            order: { id: 'ASC' },
            skip: offset,
            take: batchSize,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const stack = error instanceof Error ? error.stack : undefined;
          this.logger.error(
            `Payout batch fetch failed for course ${course.id} at offset ${offset}: ${message}`,
            stack,
          );
          failedBatches.push({ cursor: offset, error: message });
          offset += batchSize;
          continue;
        }

        if (enrollments.length === 0) {
          break;
        }

        totalCompletions += enrollments.length;
        offset += batchSize;

        if (enrollments.length < batchSize) {
          break;
        }
      }

      if (totalCompletions === 0) continue;

      const totalRevenue = totalCompletions * coursePrice;
      
      // Stripe fees: 2.9% + $0.30 per transaction
      // For simplicity, we'll use 2.9% + $0.30 per completion
      // In production, this would come from Stripe's PaymentIntent.application_fee_amount
      const stripeFeePercentage = totalRevenue * 0.029;
      const stripeFeeFixedPerCompletion = 0.30;
      const totalStripeFee = stripeFeePercentage + (stripeFeeFixedPerCompletion * totalCompletions);
      
      // Net revenue = gross - Stripe fees
      const netRevenue = totalRevenue - totalStripeFee;
      
      // Platform fee taken from net revenue
      const platformFee = (netRevenue * platformFeePercent) / 100;
      
      // Instructor share = net revenue - platform fee
      const instructorShare = netRevenue - platformFee;

      const payout = this.payoutsRepository.create({
        instructorId,
        courseId: course.id,
        totalRevenue,
        stripeFee: totalStripeFee,
        platformFee,
        instructorShare,
        status: 'pending',
        payoutDate: new Date(),
      });

      payouts.push(payout);
    }

    return this.payoutsRepository.save(payouts);
  }

  async processPayout(payoutId: string): Promise<Payout> {
    const payout = await this.payoutsRepository.findOne({
      where: { id: payoutId },
      relations: ['instructor'],
    });

    if (!payout) {
      throw new NotFoundException('Payout not found');
    }

    // Check KYC approval before processing payout
    const stellarPublicKey = payout.instructor?.stellarPublicKey;
    if (!stellarPublicKey) {
      throw new ForbiddenException('Instructor must have a Stellar public key configured to receive payouts');
    }

    const isKycApproved = await this.kycService.isApproved(stellarPublicKey);
    if (!isKycApproved) {
      payout.status = 'failed';
      await this.payoutsRepository.save(payout);
      throw new ForbiddenException('KYC verification is required before processing payouts. Please complete KYC verification.');
    }

    try {
      payout.status = 'processed';
      payout.transactionId = `TXN-${Date.now()}`;
      this.logger.log(`Payout processed for instructor ${payout.instructor.email}: $${payout.instructorShare}`);
    } catch (error) {
      payout.status = 'failed';
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Payout failed: ${message}`);
    }

    return this.payoutsRepository.save(payout);
  }

  async getInstructorPayouts(
    instructorId: string,
    page = 1,
    limit = 20,
  ): Promise<PaginatedPayouts> {
    const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 100) : 20;

    const [data, total] = await this.payoutsRepository.findAndCount({
      where: { instructorId },
      relations: ['course'],
      order: { createdAt: 'DESC' },
      skip: (safePage - 1) * safeLimit,
      take: safeLimit,
    });

    return { data, total, page: safePage, limit: safeLimit };
  }

  async getPayoutStats(instructorId: string): Promise<{
    totalEarnings: number;
    pendingPayouts: number;
    processedPayouts: number;
  }> {
    const payouts = await this.payoutsRepository.find({
      where: { instructorId },
    });

    const totalEarnings = payouts.reduce((sum, p) => sum + Number(p.instructorShare), 0);
    const pendingPayouts = payouts.filter((p) => p.status === 'pending').length;
    const processedPayouts = payouts.filter((p) => p.status === 'processed').length;

    return { totalEarnings, pendingPayouts, processedPayouts };
  }

  async getPayoutHistory(instructorId: string, limit = 10): Promise<Payout[]> {
    return this.payoutsRepository.find({
      where: { instructorId },
      relations: ['course'],
      order: { createdAt: 'DESC' },
      take: limit,
    });
  }

  async getMonthlyRevenue(instructorId: string): Promise<{ month: string; revenue: number }[]> {
    const payouts = await this.payoutsRepository.find({
      where: { instructorId, status: 'processed' },
      order: { payoutDate: 'ASC' },
    });

    const byMonth: Record<string, number> = {};
    for (const p of payouts) {
      const key = p.payoutDate.toISOString().slice(0, 7); // YYYY-MM
      byMonth[key] = (byMonth[key] ?? 0) + Number(p.instructorShare);
    }

    return Object.entries(byMonth).map(([month, revenue]) => ({ month, revenue }));
  }

  async getPerCourseRevenue(
    instructorId: string,
  ): Promise<{ courseId: string; courseTitle: string; revenue: number; payoutCount: number }[]> {
    const payouts = await this.payoutsRepository.find({
      where: { instructorId },
      relations: ['course'],
    });

    const byCourse: Record<string, { courseTitle: string; revenue: number; payoutCount: number }> = {};
    for (const p of payouts) {
      if (!byCourse[p.courseId]) {
        byCourse[p.courseId] = { courseTitle: p.course?.title ?? p.courseId, revenue: 0, payoutCount: 0 };
      }
      byCourse[p.courseId].revenue += Number(p.instructorShare);
      

/* … truncated 1017 chars — edit only what you need near the top … */
