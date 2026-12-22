import {
  Controller,
  Get,
  Param,
  Query,
  UseGuards,
  Request,
  BadRequestException,
} from '@nestjs/common';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiParam,
  ApiQuery,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import {
  InstructorAnalyticsService,
  DateRangeFilter,
} from './instructor-analytics.service';

@ApiTags('instructor-analytics')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('v1')
export class InstructorAnalyticsController {
  constructor(
    private readonly instructorAnalyticsService: InstructorAnalyticsService,
  ) {}

  /**
   * Get analytics dashboard for all courses by the authenticated instructor.
   * GET /v1/instructor/analytics
   */
  @Get('instructor/analytics')
  @UseGuards(RolesGuard)
  @Roles('instructor', 'admin')
  @ApiOperation({ summary: 'Get analytics dashboard for instructor' })
  @ApiQuery({ name: 'from', required: false, description: 'Start date (ISO 8601)' })
  @ApiQuery({ name: 'to', required: false, description: 'End date (ISO 8601)' })
  @ApiResponse({ status: 200, description: 'Analytics dashboard returned' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden — instructor or admin only' })
  getInstructorDashboard(
    @Request() req: any,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const filter = this.parseFilter(from, to);
    const instructorId = req.user.id ?? req.user.sub;
    return this.instructorAnalyticsService.getInstructorDashboard(
      instructorId,
      filter,
    );
  }

  /**
   * Get summary analytics (enrollments, revenue, completion rate by course,
   * plus a 12-week time-series breakdown) for the authenticated instructor.
   * GET /v1/instructor-analytics/summary
   */
  @Get('instructor-analytics/summary')
  @UseGuards(RolesGuard)
  @Roles('instructor', 'admin')
  @ApiOperation({ summary: 'Get summary analytics for instructor' })
  @ApiResponse({ status: 200, description: 'Summary analytics returned' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden — instructor or admin only' })
  getSummary(@Request() req: any) {
    const instructorId = req.user.id ?? req.user.sub;
    return this.instructorAnalyticsService.getSummary(instructorId);
  }

  /**
   * Get live analytics metrics for the authenticated instructor in a single
   * response: enrollments today, revenue by day for the current month,
   * completion rates per course, and active study sessions right now.
   * GET /v1/instructor-analytics/live
   */
  @Get('instructor-analytics/live')
  @UseGuards(RolesGuard)
  @Roles('instructor', 'admin')
  @ApiOperation({ summary: 'Get live analytics metrics for instructor' })
  @ApiResponse({ status: 200, description: 'Live analytics metrics returned' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden — instructor or admin only' })
  getLiveMetrics(@Request() req: any) {
    const instructorId = req.user.id ?? req.user.sub;
    return this.instructorAnalyticsService.getLiveMetrics(instructorId);
  }

  /**
   * Get detailed analytics for a specific course (instructor or admin).
   * GET /v1/courses/:id/instructor-analytics
   */
  @Get('courses/:id/instructor-analytics')
  @UseGuards(RolesGuard)
  @Roles('instructor', 'admin')
  @ApiOperation({ summary: 'Get detailed analytics for a course' })
  @ApiParam({ name: 'id', description: 'Course ID' })
  @ApiQuery({ name: 'from', required: false, description: 'Start date (ISO 8601)' })
  @ApiQuery({ name: 'to', required: false, description: 'End date (ISO 8601)' })
  @ApiResponse({ status: 200, description: 'Course analytics returned' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden — instructor or admin only' })
  @ApiResponse({ status: 404, description: 'Course not found' })
  getCourseAnalytics(
    @Request() req: any,
    @Param('id') courseId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const filter = this.parseFilter(from, to);
    const instructorId = req.user.id ?? req.user.sub;
    const isAdmin = req.user.role === 'admin';
    return this.instructorAnalyticsService.getCourseAnalytics(
      courseId,
      filter,
      instructorId,
      isAdmin,
    );
  }

  /**
   * Get per-lesson video heatmap data for a course (instructor or admin).
   * GET /v1/courses/:id/instructor-analytics/video-heatmap
   */
  @Get('courses/:id/instructor-analytics/video-heatmap')
  @UseGuards(RolesGuard)
  @Roles('instructor', 'admin')
  @ApiOperation({ summary: 'Get per-lesson video heatmap for a course' })
  @ApiParam({ name: 'id', description: 'Course ID' })
  @ApiQuery({ name: 'from', required: false, description: 'Start date (ISO 8601)' })
  @ApiQuery({ name: 'to', required: false, description: 'End date (ISO 8601)' })
  @ApiResponse({ status: 200, description: 'Video heatmap returned' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden — instructor or admin only' })
  @ApiResponse({ status: 404, description: 'Course not found' })
  getCourseVideoHeatmap(
    @Request() req: any,
    @Param('id') courseId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const filter = this.parseFilter(from, to);
    const instructorId = req.user.id ?? req.user.sub;
    const isAdmin = req.user.role === 'admin';
    return this.instructorAnalyticsService.getCourseVideoHeatmap(
      courseId,
      filter,
      instructorId,
      isAdmin,
    );
  }

  private parseFilter(from?: string, to?: string): DateRangeFilter {
    const filter: DateRangeFilter = {};
    if (from) {
      const d = new Date(from);
      if (isNaN(d.getTime())) throw new BadRequestException('Invalid "from" date');
      filter.from = d;
    }
    if (to) {
      const d = new Date(to);
      if (isNaN(d.getTime())) throw new BadRequestException('Invalid "to" date');
      filter.to = d;
    }
    return filter;
  }
}
