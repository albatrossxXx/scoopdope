const BLOCK = 'rounded bg-gray-200 dark:bg-gray-700';

/**
 * Text placeholder. The non-breaking space gives it the line height of the
 * surrounding text classes, so it always occupies exactly one line of real text.
 */
function TextBlock({ className }: { className: string }) {
  return <span className={`block ${BLOCK} ${className}`}>&nbsp;</span>;
}

interface CourseCardSkeletonProps {
  /**
   * `card` mirrors `CourseCard`; `compact` mirrors the dashboard's
   * "Recently Accessed" course tile, which is a much shorter card.
   */
  variant?: 'card' | 'compact';
}

/**
 * Loading placeholder with the same box model as the card it stands in for, so
 * swapping it for real data causes no layout shift. Keep the layout classes in
 * sync with `CourseCard` (thumbnail, one-line title, metadata, two-line
 * description, footer) and the dashboard tile.
 *
 * Hidden from assistive tech: the parent is responsible for announcing loading.
 */
export function CourseCardSkeleton({ variant = 'card' }: CourseCardSkeletonProps) {
  if (variant === 'compact') {
    return (
      <div
        data-testid="course-card-skeleton"
        aria-hidden="true"
        className="flex flex-col justify-between rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-4"
      >
        <TextBlock className="w-3/4 animate-pulse" />
        <div className="mt-3 animate-pulse">
          <div className="flex items-center justify-between text-xs mb-1">
            <TextBlock className="w-20" />
            <TextBlock className="w-16" />
          </div>
          <div className="h-1.5 w-full rounded-full bg-gray-200 dark:bg-gray-700" />
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="course-card-skeleton"
      aria-hidden="true"
      className="border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden bg-white dark:bg-gray-900 flex flex-col gap-2"
    >
      <div className="w-full h-36 bg-gray-200 dark:bg-gray-700 animate-pulse" />
      <div className="p-5 flex flex-col gap-2 flex-1 animate-pulse">
        <div className="flex items-start justify-between gap-2">
          <div className="flex-1 text-base leading-snug">
            <TextBlock className="w-3/4" />
          </div>
          {/* BookmarkButton: 16px icon + 4px padding */}
          <div className={`h-6 w-6 ${BLOCK}`} />
        </div>
        <div className="text-xs">
          <TextBlock className="w-2/3" />
        </div>
        <div className="text-xs">
          <TextBlock className="w-full" />
          <TextBlock className="w-4/5" />
        </div>
        <div className="flex items-center justify-between mt-auto pt-2">
          <div className="text-xs">
            <TextBlock className="w-16" />
          </div>
          <div className="flex items-center gap-2 text-sm">
            <TextBlock className="w-12" />
            <TextBlock className="w-16 py-1" />
          </div>
        </div>
      </div>
    </div>
  );
}
