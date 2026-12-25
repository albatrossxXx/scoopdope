import { IsEnum, IsOptional, IsString, Length, ValidateIf } from 'class-validator';

export enum CourseStatus {
  DRAFT = 'draft',
  PENDING = 'pending',
  APPROVED = 'approved',
  REJECTED = 'rejected',
  PUBLISHED = 'published',
  ARCHIVED = 'archived',
}

export class UpdateCourseStatusDto {
  @IsEnum(CourseStatus)
  status: CourseStatus;

  @ValidateIf((dto: UpdateCourseStatusDto) => dto.status === CourseStatus.REJECTED)
  @IsString()
  @Length(1, 1000, {
    message: 'rejection_reason must be between 1 and 1000 characters when rejecting a course',
  })
  rejection_reason?: string;

  @IsOptional()
  @IsString()
  @Length(1, 1000)
  rejectionReason?: string;
}
