import { IsString, IsNumber, IsOptional, Min } from 'class-validator';
import { Sanitize } from 'class-sanitizer';
import { StripHtmlSanitizer } from '../common/sanitizers/strip-html.sanitizer';

export class CreateNoteDto {
  @IsString()
  @Sanitize(StripHtmlSanitizer)
  content: string;

  @IsOptional() @IsNumber() @Min(0) timestamp?: number;
}

export class UpdateNoteDto {
  @IsOptional()
  @IsString()
  @Sanitize(StripHtmlSanitizer)
  content?: string;

  @IsOptional() @IsNumber() @Min(0) timestamp?: number;
}
