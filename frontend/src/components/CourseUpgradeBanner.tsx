import React, { useEffect, useState } from 'react';

export interface CourseUpgradeBannerProps {
  courseId: string;
  enrollmentId: string;
  currentVersion: number;
  latestVersion: number;
  onUpgrade?: () => void | Promise<void>;
}

const DISMISS_KEY_PREFIX = 'course-upgrade-banner-dismissed:';

function getDismissKey(courseId: string, latestVersion: number): string {
  return `${DISMISS_KEY_PREFIX}${courseId}:${latestVersion}`;
}

function readDismissed(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === 'true';
  } catch {
    return false;
  }
}

function writeDismissed(key: string): void {
  try {
    window.localStorage.setItem(key, 'true');
  } catch {
    // Ignore storage failures (e.g. private mode); banner simply stays visible.
  }
}

export const CourseUpgradeBanner: React.FC<CourseUpgradeBannerProps> = ({
  courseId,
  enrollmentId,
  currentVersion,
  latestVersion,
  onUpgrade,
}) => {
  const dismissKey = getDismissKey(courseId, latestVersion);
  const [dismissed, setDismissed] = useState<boolean>(() => readDismissed(dismissKey));
  const [upgrading, setUpgrading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDismissed(readDismissed(dismissKey));
  }, [dismissKey]);

  if (currentVersion >= latestVersion || dismissed) {
    return null;
  }

  const handleDismiss = () => {
    writeDismissed(dismissKey);
    setDismissed(true);
  };

  const handleUpgrade = async () => {
    setUpgrading(true);
    setError(null);
    try {
      if (onUpgrade) {
        await onUpgrade();
      } else {
        const response = await fetch(`/api/v1/enrollments/${enrollmentId}/upgrade`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        });
        if (!response.ok) {
          throw new Error(`Upgrade failed with status ${response.status}`);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to upgrade course.');
    } finally {
      setUpgrading(false);
    }
  };

  return (
    <div
      role="status"
      aria-live="polite"
      className="course-upgrade-banner"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '1rem',
        padding: '0.75rem 1rem',
        marginBottom: '1rem',
        borderRadius: '0.5rem',
        border: '1px solid #f0c36d',
        backgroundColor: '#fff8e1',
        color: '#5c4400',
      }}
    >
      <div>
        <p style={{ margin: 0 }}>
          A new version of this course is available. Upgrade to keep your progress and access the latest content.
        </p>
        {error && (
          <p role="alert" style={{ margin: '0.25rem 0 0', color: '#b00020' }}>
            {error}
          </p>
        )}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0 }}>
        <button
          type="button"
          onClick={handleUpgrade}
          disabled={upgrading}
          className="course-upgrade-banner__upgrade"
        >
          {upgrading ? 'Upgrading…' : 'Upgrade'}
        </button>
        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Dismiss upgrade notice"
          className="course-upgrade-banner__dismiss"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
};

export default CourseUpgradeBanner;
