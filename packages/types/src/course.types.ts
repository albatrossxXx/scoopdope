/**
 * Shared course-related types used by both frontend and backend.
 * @module course.types
 */

/** Possible course difficulty levels */
export type CourseLevel = 'beginner' | 'intermediate' | 'advanced';

/** Supported course languages (ISO 639-1 codes) */
export type CourseLanguage = 'en' | 'fr' | 'ar' | 'es';

/** Lifecycle status of a course */
export type CourseStatus =
  | 'draft'
  | 'under_review'
  | 'scheduled'
  | 'published'
  | 'rejected';

/**
 * Public course summary — used in list views and search results.
 */
export interface CourseSummary {
  id: string;
  title: string;
  description: string;
  level: CourseLevel;
  language: CourseLanguage;
  /** Links language variants of the same course together */
  variantGroupId?: string;
  durationHours: number;
  status: CourseStatus;
  instructorId: string | null;
  requiresKyc: boolean;
  averageRating: number | null;
  /** Notes provided by the admin when a course is rejected */
  rejectionNotes?: string | null;
  createdAt: string;
}

/**
 * DTO for creating a new course.
 */
export interface CreateCourseDto {
  /** Min 3 characters, HTML stripped */
  title: string;
  /** Min 10 characters, HTML stripped */
  description: string;
  level?: CourseLevel;
  language?: CourseLanguage;
  durationHours?: number;
  requiresKyc?: boolean;
}

/**
 * DTO for updating an existing course.
 * All fields are optional.
 */
export interface UpdateCourseDto {
  title?: string;
  description?: string;
  level?: CourseLevel;
  language?: CourseLanguage;
  durationHours?: number;
  isPublished?: boolean;
}

/** Price filter for course search */
export type CoursePriceFilter = 'free' | 'paid';

/**
 * Query parameters for filtering and paginating courses.
 */
export interface CourseQueryDto {
  search?: string;
  level?: CourseLevel;
  language?: CourseLanguage;
  status?: CourseStatus;
  instructorId?: string;
  /** Filter by price: free (price_usd = 0) or paid (price_usd > 0) */
  price?: CoursePriceFilter;
  /** Alias for `level`, used by the search filter panel */
  difficulty?: CourseLevel;
  /** Minimum average rating (inclusive), e.g. 4.0 */
  rating_min?: number;
  /** Maximum course duration in hours (inclusive) */
  duration_max?: number;
  page?: number;
  limit?: number;
  sortBy?: 'createdAt' | 'title' | 'averageRating';
  sortOrder?: 'ASC' | 'DESC';
}

/**
 * DTO for creating a course module.
 */
export interface CreateModuleDto {
  title: string;
  description?: string;
  order: number;
}

/**
 * DTO for creating a lesson within a module.
 */
export interface CreateLessonDto {
  title: string;
  content?: string;
  videoUrl?: string;
  durationMinutes?: number;
  order: number;
}

/**
 * DTO for scheduling a course to be published at a future time.
 */
export interface ScheduleCourseDto {
  /** ISO 8601 datetime string */
  scheduledAt: string;
}

/**
 * DTO for submitting a course review.
 */
export interface CreateReviewDto {
  /** 1–5 */
  rating: number;
  /** Optional review text */
  comment?: string;
}

/**
 * Completion status of a single prerequisite course for a learner.
 */
export interface PrerequisiteStatus {
  courseId: string;
  title: string;
  completed: boolean;
  /** Completion threshold (0–100) that must be met for this prerequisite set */
  requiredPct: number;
}

/**
 * Response shape for the prerequisites status endpoint of a course.
 */
export interface CoursePrerequisitesResponse {
  allSatisfied: boolean;
  prerequisites: PrerequisiteStatus[];
  /** Number of prerequisites the learner has completed */
  completedCount: number;
  /** Total number of prerequisites for the course */
  totalCount: number;
  /** Completion threshold (0–100) required to enroll */
  requiredPct: number;
}
