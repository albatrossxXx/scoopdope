import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000';
const STATIC_COURSE_LIMIT = 100;

export const revalidate = 3600;

interface Course {
  id: string;
  title: string;
  description?: string | null;
  thumbnailUrl?: string | null;
  published?: boolean;
  isPrivate?: boolean;
}

async function fetchCourse(id: string): Promise<Course | null> {
  try {
    const res = await fetch(`${API_BASE_URL}/courses/${encodeURIComponent(id)}`, {
      next: { revalidate },
    });
    if (!res.ok) return null;
    return (await res.json()) as Course;
  } catch {
    return null;
  }
}

async function fetchTopPublishedCourseIds(): Promise<string[]> {
  try {
    const res = await fetch(
      `${API_BASE_URL}/courses?published=true&sort=popularity&limit=${STATIC_COURSE_LIMIT}`,
      { next: { revalidate } },
    );
    if (!res.ok) return [];
    const data = (await res.json()) as Course[] | { items?: Course[] };
    const courses = Array.isArray(data) ? data : data.items ?? [];
    return courses
      .filter((course) => course.published !== false && !course.isPrivate)
      .slice(0, STATIC_COURSE_LIMIT)
      .map((course) => course.id);
  } catch {
    return [];
  }
}

export async function generateStaticParams(): Promise<{ id: string }[]> {
  const ids = await fetchTopPublishedCourseIds();
  return ids.map((id) => ({ id }));
}

export async function generateMetadata({
  params,
}: {
  params: { id: string };
}): Promise<Metadata> {
  const course = await fetchCourse(params.id);
  if (!course || course.published === false || course.isPrivate) {
    return { title: 'Course not found' };
  }

  const description = course.description ?? `Learn ${course.title} on our platform.`;
  const images = course.thumbnailUrl ? [{ url: course.thumbnailUrl }] : undefined;

  return {
    title: course.title,
    description,
    openGraph: {
      title: course.title,
      description,
      type: 'website',
      images,
    },
    twitter: {
      card: 'summary_large_image',
      title: course.title,
      description,
      images: course.thumbnailUrl ? [course.thumbnailUrl] : undefined,
    },
  };
}

export default async function CourseDetailPage({
  params,
}: {
  params: { id: string };
}) {
  const course = await fetchCourse(params.id);
  if (!course || course.published === false || course.isPrivate) {
    notFound();
  }

  return (
    <main className="mx-auto max-w-4xl px-4 py-8">
      <article>
        <h1 className="text-3xl font-bold">{course.title}</h1>
        {course.thumbnailUrl ? (
          <img
            src={course.thumbnailUrl}
            alt={course.title}
            className="mt-4 w-full rounded-lg"
          />
        ) : null}
        {course.description ? (
          <p className="mt-4 text-gray-700">{course.description}</p>
        ) : null}
      </article>
    </main>
  );
}
