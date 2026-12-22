import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  Res,
  BadRequestException,
} from '@nestjs/common';
import { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { AssignmentsService } from './assignments.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { AssignmentOwnershipGuard } from './assignment-ownership.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiConsumes, ApiBody, ApiResponse } from '@nestjs/swagger';
import { RubricScore } from './peer-review.entity';
import { User } from '../users/user.entity';
import {
  MAX_ASSIGNMENT_UPLOAD_BYTES,
  validateAssignmentUpload,
  ALLOWED_SUBMISSION_MIME_TYPES,
} from './assignment-upload.validation';
import { SubmissionStorageService } from './submission-storage.service';

interface CreateAssignmentPayload {
  title: string;
  description?: string;
  courseId?: string;
  dueDate?: string | Date;
}

@ApiTags('assignments')
@Controller('assignments')
export class AssignmentsController {
  constructor(
    private assignmentsService: AssignmentsService,
    private submissionStorage: SubmissionStorageService,
  ) {}

  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'instructor')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a new assignment' })
  createAssignment(@Body() data: CreateAssignmentPayload) {
    return this.assignmentsService.createAssignment({
      ...data,
      dueDate: data.dueDate ? new Date(data.dueDate) : undefined,
    });
  }

  @Get('course/:courseId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get assignments for a course' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Not found' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  getAssignmentsByCourse(@Param('courseId') courseId: string) {
    return this.assignmentsService.getAssignmentsByCourse(courseId);
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get assignment details' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Not found' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  getAssignment(@Param('id') id: string) {
    return this.assignmentsService.getAssignment(id);
  }

  @Post(':id/submit')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
      },
    },
  })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_ASSIGNMENT_UPLOAD_BYTES } }))
  @ApiOperation({ summary: 'Submit an assignment' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Not found' })
  @ApiResponse({ status: 413, description: 'Uploaded file exceeds the 20 MB limit' })
  @ApiResponse({ status: 422, description: 'File type or file content is not allowed' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  async submitAssignment(
    @CurrentUser() user: Pick<User, 'id'>,
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    // Validates extension, declared MIME type and magic bytes; throws 400 on mismatch.
    validateAssignmentUpload(file);
    // Store in a private S3 bucket; returns the object key, never a public URL.
    const storageKey = await this.submissionStorage.uploadSubmission({
      userId: user.id,
      assignmentId: id,
      file,
    });
    return this.assignmentsService.submitAssignment(user.id, id, storageKey);
  }

  @Get('submissions/:id/download')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get a pre-signed download URL for a submission' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Not found' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  async downloadSubmission(
    @CurrentUser() user: Pick<User, 'id'>,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const submission = await this.assignmentsService.getSubmissionForDownload(user.id, id);
    const storageKey = submission?.fileUrl;
    if (!storageKey) {
      throw new BadRequestException('Submission has no stored file');
    }

    const { url, contentType } = await this.submissionStorage.createPresignedDownloadUrl(storageKey);
    const safeContentType = ALLOWED_SUBMISSION_MIME_TYPES.includes(contentType)
      ? contentType
      : 'application/octet-stream';

    // Force download and never let the browser sniff/execute the stored file.
    res.setHeader('Content-Disposition', 'attachment');
    res.setHeader('Content-Type', safeContentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');

    return { url, contentType: safeContentType, disposition: 'attachment' };
  }

  @Get(':id/my-submission')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current user submission for an assignment' })
  getMySubmission(@CurrentUser() user: Pick<User, 'id'>, @Param('id') id: string) {
    return this.assignmentsService.getSubmissionByUser(user.id, id);
  }

  @Post(':id/assign-reviewers')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'instructor')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Trigger reviewer assignment for an assignment' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Not found' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  assignReviewers(@Param('id') id: string) {
    return this.assignmentsService.assignReviewers(id);
  }

  @Get('my-reviews')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get peer reviews assigned to the current user' })
  getMyReviews(@CurrentUser() user: Pick<User, 'id'>) {
    return this.assignmentsService.getReviewsForUser(user.id);
  }

  @Post('reviews/:submissionId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Submit a peer review' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Not found' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  submitReview(
    @CurrentUser() user: Pick<User, 'id'>,
    @Param('submissionId') submissionId: string,
    @Body() data: { scores: RubricScore[]; overallFeedback: string },
  ) {
    return this.assignmentsService.submitPeerReview(
      user.id,
      submissionId,
      data.scores,
      data.overallFeedback,
    );
  }

  @Patch('submissions/:id/override')
  @UseGuards(JwtAuthGuard, RolesGuard, AssignmentOwnershipGuard)
  @Roles('admin', 'instructor')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Instructor override for submission grade' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Not found' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  instructorOverride(
    @Param('id') id: string,
    @Body() data: { grade: number; feedback: string },
  ) {
    return this.assignmentsService.instructorOverride(id, data.grade, data.feedback);
  }
}
