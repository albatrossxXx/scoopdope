import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CourseCardSkeleton } from '@/components/courses/CourseCardSkeleton';
import CoursesPage from '@/app/courses/page';
import DashboardPage from '@/app/dashboard/page';

const { apiGet } = vi.hoisted(() => ({ apiGet: vi.fn() }));

vi.mock('@/lib/api', () => ({ default: { get: apiGet, post: vi.fn() } }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(''),
}));
vi.mock('@/lib/auth-context', () => {
  const state = {
    isLoading: false,
    token: 'fake-token',
    user: { id: 'user-1', username: 'testuser', email: 'test@example.com' },
  };
  return { useAuth: () => ({ state, dispatch: vi.fn() }) };
});
// Unrelated dashboard widgets with their own data fetching.
vi.mock('@/components/onboarding/OnboardingWizard', () => ({ default: () => null }));
vi.mock('@/components/dashboard/BalanceWidget', () => ({ BalanceWidget: () => null }));
vi.mock('@/components/dashboard/UserActivityDashboard', () => ({
  UserActivityDashboard: () => null,
}));

const skeletons = () => screen.queryAllByTestId('course-card-skeleton');

beforeEach(() => {
  vi.unstubAllGlobals();
  apiGet.mockReset();
});

describe('CourseCardSkeleton', () => {
  it('pulses and is hidden from assistive technology', () => {
    const { container } = render(<CourseCardSkeleton />);

    expect(screen.getByTestId('course-card-skeleton')).toHaveAttribute('aria-hidden', 'true');
    expect(container.querySelector('.animate-pulse')).toBeInTheDocument();
  });

  it('is shown on CoursesPage while loading, then replaced by the courses', async () => {
    let resolveCourses!: (response: unknown) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise((resolve) => (resolveCourses = resolve)))
    );
    apiGet.mockResolvedValue({ data: [] });

    render(<CoursesPage />);

    expect(skeletons()).toHaveLength(9);
    expect(screen.getByRole('grid', { name: 'Courses list' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('Loading courses…')).toBeInTheDocument();

    resolveCourses({
      ok: true,
      json: async () => ({
        data: [{ id: '1', title: 'Intro to Stellar', level: 'beginner' }],
        total: 1,
        page: 1,
        limit: 9,
      }),
    });

    expect(await screen.findByText('Intro to Stellar')).toBeInTheDocument();
    expect(skeletons()).toHaveLength(0);
    expect(screen.getByText('1 course found')).toBeInTheDocument();
  });

  it('is shown on DashboardPage while loading, then replaced by the courses', async () => {
    let resolveProgress!: (response: unknown) => void;
    apiGet.mockImplementation((url: string) => {
      if (url.endsWith('/progress')) return new Promise((resolve) => (resolveProgress = resolve));
      if (url === '/courses/1') {
        return Promise.resolve({ data: { id: '1', title: 'Intro to Stellar' } });
      }
      return Promise.resolve({ data: [] });
    });

    render(<DashboardPage />);

    expect(skeletons()).toHaveLength(3);

    resolveProgress({ data: [{ id: 'p1', courseId: '1', progressPct: 45 }] });

    expect((await screen.findAllByText('Intro to Stellar')).length).toBeGreaterThan(0);
    expect(skeletons()).toHaveLength(0);
  });
});
