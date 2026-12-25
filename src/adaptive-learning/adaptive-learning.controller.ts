import { Controller, Get, Post, Body, Param, Query, UseGuards, Req } from '@nestjs/common';
import { AdaptiveLearningService } from './adaptive-learning.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CreateRecommendationDto } from './dto/create-recommendation.dto';
import { UpdateLearnerProfileDto } from './dto/update-learner-profile.dto';

@Controller('api/v1')
@UseGuards(JwtAuthGuard)
export class AdaptiveLearningController {
  constructor(private readonly adaptiveLearningService: AdaptiveLearningService) {}

  @Get('recommendations')
  async getRecommendations(@Req() req: any, @Query('limit') limit?: string) {
    const userId = req.user?.id ?? req.user?.sub;
    const parsedLimit = limit ? Math.min(Math.max(parseInt(limit, 10) || 10, 1), 50) : 10;
    return this.adaptiveLearningService.getRecommendations(userId, parsedLimit);
  }

  @Get('recommendations/:userId')
  async getRecommendationsForUser(
    @Param('userId') userId: string,
    @Query('limit') limit?: string,
  ) {
    const parsedLimit = limit ? Math.min(Math.max(parseInt(limit, 10) || 10, 1), 50) : 10;
    return this.adaptiveLearningService.getRecommendations(userId, parsedLimit);
  }

  @Post('recommendations')
  async createRecommendation(@Body() dto: CreateRecommendationDto) {
    return this.adaptiveLearningService.createRecommendation(dto);
  }

  @Get('learner-profile')
  async getLearnerProfile(@Req() req: any) {
    const userId = req.user?.id ?? req.user?.sub;
    return this.adaptiveLearningService.getLearnerProfile(userId);
  }

  @Post('learner-profile/quiz-attempt')
  async recordQuizAttempt(@Req() req: any, @Body() dto: UpdateLearnerProfileDto) {
    const userId = req.user?.id ?? req.user?.sub;
    return this.adaptiveLearningService.updateProfileAfterQuizAttempt(userId, dto);
  }

  @Post('learner-profile/course-completion')
  async recordCourseCompletion(@Req() req: any, @Body() dto: UpdateLearnerProfileDto) {
    const userId = req.user?.id ?? req.user?.sub;
    return this.adaptiveLearningService.updateProfileAfterCourseCompletion(userId, dto);
  }
}
