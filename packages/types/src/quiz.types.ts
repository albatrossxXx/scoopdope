/**
 * Shared quiz-related types.
 * @module quiz.types
 */

/** A single answer option for a quiz question */
export interface QuizAnswerOption {
  id: string;
  text: string;
  isCorrect: boolean;
}

/** A single quiz question */
export interface QuizQuestion {
  id: string;
  quizId: string;
  text: string;
  order: number;
  answers: QuizAnswerOption[];
}

/** Quiz metadata */
export interface Quiz {
  id: string;
  lessonId: string;
  title: string;
  description: string | null;
  passingScore: number;
  /** Maximum number of attempts allowed within the cooldown window (default: 3) */
  maxAttempts: number;
  /** Cooldown period in hours after the last attempt before attempts reset (default: 24) */
  cooldownHours: number;
  isPublished: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * DTO for submitting a quiz attempt.
 */
export interface SubmitQuizAttemptDto {
  quizId: string;
  /** Map of questionId → answerId */
  answers: Record<string, string>;
}

/**
 * Result of a quiz attempt.
 */
export interface QuizAttemptResult {
  id: string;
  quizId: string;
  userId: string;
  score: number;
  passed: boolean;
  attemptedAt: string;
  /** ISO timestamp when the student may retry after exhausting maxAttempts */
  retryAfter?: string;
}

/**
 * Error payload returned when a student exceeds the quiz max attempts.
 */
export interface QuizAttemptLimitError {
  statusCode: number;
  message: string;
  /** ISO timestamp when the student may retry */
  retryAfter: string;
}
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>