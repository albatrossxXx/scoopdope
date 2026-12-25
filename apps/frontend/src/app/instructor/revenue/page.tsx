'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import api from '@/lib/api';
import { ProtectedRoute } from '@/components/ProtectedRoute';
import { useAuthStore } from '@/store/auth.store';

interface MonthlyRevenue {
  month: string;
  revenue: number;
}

interface CourseRevenue {
  courseId: string;
  courseTitle: string;
  revenue: number;
  payoutCount: number;
}

interface Projection {
  projectedMonthly: number;
  trend: 'up' | 'down' | 'stable';
}

interface PayoutRecord {
  id: string;
  courseId: string;
  course: { title: string };
  instructorShare: number;
  status: string;
  transactionId: string | null;
  payoutDate: string;
}

interface PaginatedPayouts {
  data: PayoutRecord[];
  total: number;
  page: number;
  limit: number;
}

interface Stats {
  totalEarnings: number;
  pendingPayouts: number;
  processedPayouts: number;
}

interface RevenueShare {
  revenueSharePercent: number;
}

const TREND_ICON = { up: '↑', down: '↓', stable: '→' } as const;
const TREND_COLOR = {
  up: 'text-green-600 dark:text-green-400',
  down: 'text-red-600 dark:text-red-400',
  stable: 'text-gray-500 dark:text-gray-400',
} as const;

const PAYOUTS_PAGE_SIZE = 20;

function StatCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-4">
      <p className="text-sm text-gray-500 dark:text-gray-400">{label}</p>
      <p className="text-2xl font-bold text-gray-900 dark:text-gray-100 mt-1">{value}</p>
      {sub && <p className="text-xs text-gray-400 mt-0.5">{sub}</p>}
    </div>
  );
}

function HorizontalBar({ label, value, max }: { label: string; value: number; max: number }) {
  const pct = max > 0 ? (value / max) * 100 : 0;
  return (
    <div>
      <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400 mb-1">
        <span className="truncate max-w-[60%]">{label}</span>
        <span>${value.toFixed(2)}</span>
      </div>
      <div className="h-2 w-full rounded-full bg-gray-200 dark:bg-gray-700">
        <div className="h-full rounded-full bg-indigo-500" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export default function RevenueAnalyticsPage() {
  const { user } = useAuthStore();
  const instructorId = user?.id ?? '';

  const [stats, setStats] = useState<Stats | null>(null);
  const [monthly, setMonthly] = useState<MonthlyRevenue[]>([]);
  const [perCourse, setPerCourse] = useState<CourseRevenue[]>([]);
  const [projection, setProjection] = useState<Projection | null>(null);
  const [history, setHistory] = useState<PayoutRecord[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyPage, setHistoryPage] = useState(1);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [revenueSharePercent, setRevenueSharePercent] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!instructorId) return;
    Promise.all([
      api.get(`/v1/payouts/instructor/${instructorId}/stats`),
      api.get(`/v1/payouts/instructor/${instructorId}/monthly`),
      api.get(`/v1/payouts/instructor/${instructorId}/per-course`),
      api.get(`/v1/payouts/instructor/${instructorId}/projection`),
      api.get(`/v1/payouts/instructor/${instructorId}/history?page=1&limit=${PAYOUTS_PAGE_SIZE}`),
      api.get(`/v1/instructors/${instructorId}/revenue-share`),
    ])
      .then(([s, m, pc, proj, h, rs]) => {
        setStats(s.data);
        setMonthly(m.data ?? []);
        setPerCourse(pc.data ?? []);
        setProjection(proj.data);
        const paginated = h.data as PaginatedPayouts | PayoutRecord[];
        if (Array.isArray(paginated)) {
          setHistory(paginated);
          setHistoryTotal(paginated.length);
        } else {
          setHistory(paginated?.data ?? []);
          setHistoryTotal(paginated?.total ?? 0);
        }
        setHistoryPage(1);
        const share = (rs.data as RevenueShare)?.revenueSharePercent;
        setRevenueSharePercent(typeof share === 'number' ? share : null);
      })
      .catch(() => {
        // Use mock data on error
        setStats({ totalEarnings: 1240, pendingPayouts: 2, processedPayouts: 8 });
        setMonthly([
          { month: '2026-02', revenue: 320 },
          { month: '2026-03', revenue: 410 },
          { month: '2026-04', revenue: 380 },
          { month: '2026-05', revenue: 510 },
        ]);
        setPerCourse([
          { courseId: '1', courseTitle: 'Intro to Stellar', revenue: 800, payoutCount: 5 },
          { courseId: '2', courseTitle: 'Soroban Smart Contracts', revenue: 440, payoutCount: 3 },
        ]);
        setProjection({ projectedMonthly: 560, trend: 'up' });
        setHistory([]);
        setHistoryTotal(0);
        setHistoryPage(1);
        setRevenueSharePercent(70);
      })
      .finally(() => setLoading(false));
  }, [instructorId]);

  const loadHistoryPage = (page: number) => {
    if (!instructorId || page < 1) return;
    setHistoryLoading(true);
    api
      .get(`/v1/payouts/instructor/${instructorId}/history?page=${page}&limit=${PAYOUTS_PAGE_SIZE}`)
      .then((res) => {
        const paginated = res.data as PaginatedPayouts | PayoutRecord[];
        if (Array.isArray(paginated)) {
          setHistory(paginated);
          setHistoryTotal(paginated.length);
        } else {
          setHistory(paginated?.data ?? []);
          setHistoryTotal(paginated?.total ?? 0);
        }
        setHistoryPage(page);
      })
      .catch(() => {
        // Keep current page on error
      })
      .finally(() => setHistoryLoading(false));
  };

  const totalHistoryPages = Math.max(1, Math.ceil(historyTotal / PAYOUTS_PAGE_SIZE));
  const maxMonthly = Math.max(...monthly.map((m) => m.revenue), 1);
  const maxCourse = Math.max(...perCourse.map((c) => c.revenue), 1);

  return (
    <ProtectedRoute>
      <main className="max-w-5xl mx-auto p-8 space-y-8">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-bold text-gray-900 dark:text-white">Revenue Analytics</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
              Earnings breakdown, payout history, and projections
            </p>
          </div>
          <Link
            href="/instructor/dashboard"
            className="text-sm text-blue-600 dark:text-blue-400 hover:underline"
          >
            ← Dashboard
          </Link>
        </div>

        {/* Summary Stats */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <StatCard
            label="Total Earnings"
            value={loading ? '…' : `$${stats?.totalEarnings?.toFixed(2) ?? '0.00'}`}
          />
          <StatCard
            label="Pending Payouts"
            value={loading ? '…' : String(stats?.pendingPayouts ?? 0)}
          />
          <StatCard
            label="Processed Payouts"
            value={loading ? '…' : String(stats?.processedPayouts ?? 0)}
          />
          <StatCard
            label="Projected (Next Month)"
            value={loading ? '…' : `$${projection?.projectedMonthly?.toFixed(2) ?? '0.00'}`}
            sub={
              projection
                ? `Trend: ${TREND_ICON[projection.trend]} ${projection.trend}`
                : undefined
            }
          />
          <StatCard
            label="Your Revenue Share"
            value={
              loading ? '…' : revenueSharePercent !== null ? `${revenueSharePercent}%` : '—'
            }
            sub="Applied to each payout"
          />
        </div>

        {/* Monthly Revenue Chart */}
        <section>
          <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100 mb-3">
            Monthly Earnings
          </h2>
          <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-4 space-y-3">
            {loading ? (
              Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="h-4 bg-gray-200 dark:bg-gray-700 rounded animate-pulse" />
              ))
            ) : monthly.length === 0 ? (
              <p className="text-sm text-gray-500">No monthly data yet.</p>
            ) : (
              monthly.map((m) => (
                <HorizontalBar key={m.month} label={m.month} value={m.revenue} max={maxMonthly} />
              ))
            )}
          </div>
        </section>

        {/* Per-Course Revenue */}
        <section>
          <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100 mb-3">
            Revenue by Course
          </h2>
          <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-4 space-y-3">
            {loading ? (
              Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="h-4 bg-gray-200 dark:bg-gray-700 rounded animate-pulse" />
              ))
            ) : perCourse.length === 0 ? (
              <p className="text-sm text-gray-500">No course revenue data yet.</p>
            ) : (
              perCourse.map((c) => (
                <HorizontalBar
                  key={c.courseId}
                  label={c.courseTitle}
                  value={c.revenue}
                  max={maxCourse}
                />
              ))
            )}
          </div>
        </section>

        {/* Payout History */}
        <section>
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100">
              Payout History
            </h2>
            {historyTotal > 0 && (
              <span className="text-xs text-gray-500 dark:text-gray-400">
                {historyTotal} total
              </span>
            )}
          </div>
          <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 overflow-hidden">
            {loading || historyLoading ? (
              <div className="p-4 space-y-3">
                {Array.from({ length: 4 }).map((_, i) => (
                  <div key={i} className="h-4 bg-gray-200 dark:bg-gray-700 rounded animate-pulse" />
                ))}
              </div>
            ) : history.length === 0 ? (
              <p className="p-4 text-sm text-gray-500">No payout history yet.</p>
            ) : (
              <table className="w-full text-sm">
                <thead className="bg-gray-50 dark:bg-gray-800 text-gray-500 dark:text-gray-400">
                  <tr>
                    <th className="text-left px-4 py-2 font-medium">Course</th>
                    <th className="text-right px-4 py-2 font-medium">Share</th>
                    <th className="text-left px-4 py-2 font-medium">Status</th>
                    <th className="text-left px-4 py-2 font-medium">Date</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((p) => (
                    <tr
                      key={p.id}
                      className="border-t border-gray-100 dark:border-gray-800"
                    >
                      <td className="px-4 py-2 text-gray-900 dark:text-gray-100">
                        {p.course?.title ?? '—'}
                      </td>
                      <td className="px-4 py-2 text-right text-gray-900 dark:text-gray-100">
                        ${p.instructorShare?.toFixed(2) ?? '0.00'}
                      </td>
                      <td className="px-4 py-2 text-gray-500 dark:text-gray-400">{p.status}</td>
                      <td className="px-4 py-2 text-gray-500 dark:text-gray-400">
                        {p.payoutDate ? new Date(p.payoutDate).toLocaleDateString() : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          {totalHistoryPages > 1 && (
            <div className="flex items-center justify-between mt-3">
              <button
                type="button"
                onClick={() => loadHistoryPage(historyPage - 1)}
                disabled={historyPage <= 1 || historyLoading}
                className="text-sm px-3 py-1.5 rounded border border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-200 disabled:opacity-40"
              >
                Previous
              </button>
              <span className="text-xs text-gray-500 dark:text-gray-400">
                Page {historyPage} of {totalHistoryPages}
              </span>
              <button
                type="button"
                onClick={() => loadHistoryPage(historyPage + 1)}
                disabled={historyPage >= totalHistoryPages || historyLoading}
                className="text-sm px-3 py-1.5 rounded border border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-200 disabled:opacity-40"
              >
                Next
              </button>
            </div>
          )}
        </section>
      </main>
    </ProtectedRoute>
  );
}
