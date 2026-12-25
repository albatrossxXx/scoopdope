import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { PrerequisitesService } from './prerequisites.service';

@ApiTags('course-prerequisites')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('courses/:courseId/prerequisites')
export class PrerequisitesController {
  constructor(private readonly prereqService: PrerequisitesService) {}

  @Get()
  @Roles('admin', 'instructor', 'student')
  @ApiOperation({ summary: 'List prerequisites for a course' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Not found' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  getPrerequisites(@Param('courseId') courseId: string) {
    return this.prereqService.getPrerequisites(courseId);
  }

  @Get('chain')
  @Roles('admin', 'instructor', 'student')
  @ApiOperation({ summary: 'Get full prerequisite chain for visualization' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Not found' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  getChain(@Param('courseId') courseId: string) {
    return this.prereqService.getPrerequisiteChain(courseId);
  }

  @Get('status')
  @Roles('admin', 'instructor', 'student')
  @ApiOperation({ summary: 'Get prerequisite completion status for the current user' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Not found' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  getStatus(
    @Param('courseId') courseId: string,
    @Request() req: { user: { id: string } },
  ) {
    return this.prereqService.getPrerequisiteStatus(courseId, req.user.id);
  }

  @Post()
  @Roles('admin', 'instructor')
  @ApiOperation({ summary: 'Add a prerequisite to a course' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Not found' })
  @ApiResponse({ status: 422, description: 'Unprocessable entity - prerequisite would create a circular dependency' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  addPrerequisite(
    @Param('courseId') courseId: string,
    @Body('prerequisiteId') prerequisiteId: string,
    @Body('requiredPct') requiredPct?: number,
  ) {
    const pct = requiredPct === undefined ? undefined : this.parseRequiredPct(requiredPct);
    return this.prereqService.addPrerequisite(courseId, prerequisiteId, pct);
  }

  @Patch(':prerequisiteId')
  @Roles('admin', 'instructor')
  @ApiOperation({ summary: 'Update the completion threshold for a prerequisite' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Not found' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  updatePrerequisite(
    @Param('courseId') courseId: string,
    @Param('prerequisiteId') prerequisiteId: string,
    @Body('requiredPct') requiredPct: number,
  ) {
    const pct = this.parseRequiredPct(requiredPct);
    return this.prereqService.updatePrerequisite(courseId, prerequisiteId, pct);
  }

  private parseRequiredPct(value: unknown): number {
    const pct = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof pct !== 'number' || !Number.isInteger(pct) || pct < 0 || pct > 100) {
      throw new BadRequestException('requiredPct must be an integer between 0 and 100');
    }
    return pct;
  }

  @Delete(':prerequisiteId')
  @Roles('admin', 'instructor')
  @ApiOperation({ summary: 'Remove a prerequisite from a course' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Not found' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  removePrerequisite(
    @Param('courseId') courseId: string,
    @Param('prerequisiteId') prerequisiteId: string,
  ) {
    return this.prereqService.removePrerequisite(courseId, prerequisiteId);
  }

  @Post('validate/:userId')
  @Roles('admin')
  @ApiOperation({ summary: 'Check if a user satisfies prerequisites (admin can override)' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Not found' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  validatePrerequisites(
    @Param('courseId') courseId: string,
    @Param('userId') userId: string,
    @Body('adminOverride') adminOverride?: boolean,
  ) {
    return this.prereqService.validatePrerequisites(userId, courseId, adminOverride ?? false);
  }
}

@ApiTags('admin-prerequisites')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('admin/prerequisites')
export class AdminPrerequisitesController {
  constructor(private readonly prereqService: PrerequisitesService) {}

  @Post('validate-graph')
  @Roles('admin')
  @ApiOperation({ summary: 'Validate the entire prerequisite graph and report all cycles' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  validateGraph() {
    return this.prereqService.validateGraph();
  }
}

@ApiTags('courses')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('courses')
export class CoursePrerequisitesController {
  constructor(private readonly prerequisitesService: PrerequisitesService) {}

  @Get(':id/prerequisites')
  @ApiOperation({ summary: 'Get prerequisites for a course with per-user completion status' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Not found' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  async getPrerequisites(
    @Param('id') courseId: string,
    @Request() req: { user: { id: string } },
  ) {
    return this.prerequisitesService.getPrerequisiteStatus(courseId, req.user.id);
  }
}
