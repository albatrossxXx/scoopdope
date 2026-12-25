export interface CourseSummary {
  id: string;
  title: string;
  description?: string | null;
  thumbnailUrl?: string | null;
  isPublished?: boolean;
  isPrivate?: boolean;
  enrollmentCount?: number;
}

const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_URL ??
  process.env.API_URL ??
  'http://localhost:3000';

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T | null> {
  try {
    const res = await fetch(`${API_BASE_URL}${path}`, {
      ...init,
      headers: { Accept: 'application/json', ...(init?.headers ?? {}) },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/**
 * Fetches the top N published, public course IDs ordered by popularity.
 * Used by `generateStaticParams` to pre-render course detail pages at build time.
 */
export async function getTopPublishedCourseIds(limit = 100): Promise<string[]> {
  const data = await fetchJson<CourseSummary[] | { items?: CourseSummary[] }>(
    `/courses?published=true&visibility=public&sort=popular&limit=${limit}`,
    { next: { revalidate: 3600 } },
  );

  const courses = Array.isArray(data) ? data : data?.items ?? [];

  return courses
    .filter((course) => course.isPublished !== false && course.isPrivate !== true)
    .slice(0, limit)
    .map((course) => course.id);
}

/**
 * Fetches a single course by ID. Returns null when the course does not exist,
 * is unpublished, or is private so callers can respond with `notFound()`.
 */
export async function getCourseById(id: string): Promise<CourseSummary | null> {
  const course = await fetchJson<CourseSummary>(`/courses/${encodeURIComponent(id)}`, {
    next: { revalidate: 3600 },
  });

  if (!course) return null;
  if (course.isPublished === false || course.isPrivate === true) return null;

  return course;
}
