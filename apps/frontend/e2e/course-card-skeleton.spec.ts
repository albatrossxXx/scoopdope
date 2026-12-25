import { test, expect, type Page } from '@playwright/test';

/**
 * The course skeletons must occupy the same space as the loaded cards, so that
 * cumulative layout shift (CLS) is 0 when the course data arrives.
 */

const COURSES = Array.from({ length: 9 }, (_, i) => ({
  id: String(i + 1),
  title: `Stellar course ${i + 1}`,
  level: 'beginner',
  language: 'en',
  durationHours: 8,
  price: 0,
  rating: 4.7,
  description:
    'Learn the fundamentals of the Stellar network, including accounts, assets, wallets, ' +
    'anchors, payments and Soroban smart contracts, then build and deploy your own project.',
  thumbnailUrl: 'https://example.com/thumbnail.png',
}));

/** Signs in with a fake token and holds the course list until the returned function is called. */
async function openCoursesWhileLoading(page: Page) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64');
  const token = `${encode({ alg: 'none' })}.${encode({
    sub: 'user-1',
    username: 'e2e',
    email: 'e2e@example.com',
    role: 'student',
    exp: 4102444800,
  })}.x`;

  await page.addInitScript((value) => {
    localStorage.setItem('token', value);
    (window as any).__cls = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as any[]) {
        if (!entry.hadRecentInput) (window as any).__cls += entry.value;
      }
    }).observe({ type: 'layout-shift', buffered: true });
  }, token);

  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));

  await page.route(/\/bundles$/, (route) => route.fulfill({ json: [] }));
  await page.route(/\/v1\/categories$/, (route) => route.fulfill({ json: [] }));
  await page.route(/\/courses\?.*\blimit=/, async (route) => {
    await released;
    const pageNumber = Number(new URL(route.request().url()).searchParams.get('page'));
    const data = pageNumber === 1 ? COURSES : [];
    await route.fulfill({ json: { data, total: COURSES.length, page: pageNumber, limit: 9 } });
  });
  await page.route(/\/_next\/image/, (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="144"/>',
    })
  );

  await page.goto('/en/courses');
  return release;
}

for (const viewport of [
  { name: 'mobile', width: 375, height: 800 },
  { name: 'tablet', width: 800, height: 1000 },
  { name: 'desktop', width: 1280, height: 800 },
  // Tall enough for the content below the grid to be visible and able to shift.
  { name: 'tall desktop', width: 1280, height: 2400 },
]) {
  test(`courses load without layout shift (${viewport.name})`, async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'The layout-shift API is Chromium only');
    await page.setViewportSize({ width: viewport.width, height: viewport.height });

    const release = await openCoursesWhileLoading(page);

    const skeletons = page.getByTestId('course-card-skeleton');
    await expect(skeletons).toHaveCount(COURSES.length);
    await page.waitForLoadState('load');
    const skeletonBox = await skeletons.first().boundingBox();
    const clsBefore = await page.evaluate(() => (window as any).__cls);

    release();

    const cards = page.getByRole('grid', { name: 'Courses list' }).getByRole('gridcell');
    await expect(cards).toHaveCount(COURSES.length);
    await expect(skeletons).toHaveCount(0);
    // Layout-shift entries are delivered after the frame in which they happen.
    await page.waitForTimeout(500);

    expect(await cards.first().boundingBox()).toEqual(skeletonBox);
    expect((await page.evaluate(() => (window as any).__cls)) - clsBefore).toBe(0);
  });
}
