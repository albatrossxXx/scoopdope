import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';

interface Lesson {
  id: string;
  title: string;
  completed?: boolean;
}

interface Course {
  id: string;
  title: string;
  description?: string;
  latestVersion?: number;
  lessons?: Lesson[];
}

interface Enrollment {
  id: string;
  courseId: string;
  version: number;
  completedLessonIds?: string[];
}

const BANNER_TEXT =
  'A new version of this course is available. Upgrade to keep your progress and access the latest content.';

function dismissKey(courseId: string, version: number): string {
  return `course-upgrade-banner-dismissed:${courseId}:${version}`;
}

function isDismissed(courseId: string, version: number): boolean {
  try {
    return window.localStorage.getItem(dismissKey(courseId, version)) === '1';
  } catch {
    return false;
  }
}

function setDismissed(courseId: string, version: number): void {
  try {
    window.localStorage.setItem(dismissKey(courseId, version), '1');
  } catch {
    // ignore storage failures (private mode, quota, etc.)
  }
}

interface CourseUpgradeBannerProps {
  onUpgrade: () => void;
  onDismiss: () => void;
  upgrading: boolean;
}

function CourseUpgradeBanner({ onUpgrade, onDismiss, upgrading }: CourseUpgradeBannerProps) {
  return (
    <div
      role="status"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '1rem',
        padding: '0.75rem 1rem',
        marginBottom: '1rem',
        borderRadius: '0.5rem',
        background: '#eef6ff',
        border: '1px solid #b6d4fe',
        color: '#084298',
      }}
    >
      <span>{BANNER_TEXT}</span>
      <div style={{ display: 'flex', gap: '0.5rem', flexShrink: 0 }}>
        <button type="button" onClick={onUpgrade} disabled={upgrading}>
          {upgrading ? 'Upgrading…' : 'Upgrade'}
        </button>
        <button type="button" onClick={onDismiss} aria-label="Dismiss upgrade banner">
          Dismiss
        </button>
      </div>
    </div>
  );
}

export default function CourseDetail() {
  const { id } = useParams<{ id: string }>();
  const [course, setCourse] = useState<Course | null>(null);
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [upgrading, setUpgrading] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);

  const loadCourse = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    try {
      const [courseRes, enrollmentRes] = await Promise.all([
        fetch(`/api/v1/courses/${id}`),
        fetch(`/api/v1/enrollments?courseId=${id}`),
      ]);
      if (!courseRes.ok) throw new Error('Failed to load course');
      const courseData: Course = await courseRes.json();
      setCourse(courseData);

      if (enrollmentRes.ok) {
        const enrollmentData = await enrollmentRes.json();
        const list: Enrollment[] = Array.isArray(enrollmentData)
          ? enrollmentData
          : enrollmentData?.enrollments ?? [];
        const match = list.find((e) => e.courseId === id) ?? null;
        setEnrollment(match);
        if (match && typeof courseData.latestVersion === 'number') {
          setBannerDismissed(isDismissed(id, match.version));
        }
      } else {
        setEnrollment(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load course');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void loadCourse();
  }, [loadCourse]);

  const showUpgradeBanner = useMemo(() => {
    if (!course || !enrollment || bannerDismissed) return false;
    if (typeof course.latestVersion !== 'number') return false;
    return enrollment.version < course.latestVersion;
  }, [course, enrollment, bannerDismissed]);

  const handleDismiss = () => {
    if (id && enrollment) {
      setDismissed(id, enrollment.version);
    }
    setBannerDismissed(true);
  };

  const handleUpgrade = async () => {
    if (!enrollment) return;
    setUpgrading(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/enrollments/${enrollment.id}/upgrade`, {
        method: 'POST',
      });
      if (!res.ok) throw new Error('Failed to upgrade enrollment');
      await loadCourse();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to upgrade enrollment');
    } finally {
      setUpgrading(false);
    }
  };

  if (loading) {
    return <div>Loading course…</div>;
  }

  if (error && !course) {
    return <div role="alert">{error}</div>;
  }

  if (!course) {
    return <div>Course not found.</div>;
  }

  const completedIds = new Set(enrollment?.completedLessonIds ?? []);

  return (
    <div>
      {showUpgradeBanner && (
        <CourseUpgradeBanner
          onUpgrade={handleUpgrade}
          onDismiss={handleDismiss}
          upgrading={upgrading}
        />
      )}
      {error && <div role="alert">{error}</div>}
      <h1>{course.title}</h1>
      {course.description && <p>{course.description}</p>}
      {course.lessons && course.lessons.length > 0 && (
        <ul>
          {course.lessons.map((lesson) => (
            <li key={lesson.id}>
              {lesson.title}
              {(lesson.completed || completedIds.has(lesson.id)) && ' ✓'}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
