import React, { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../services/api';

export interface CourseApprovalItem {
  id: string;
  title: string;
  instructorName?: string;
  status: 'pending' | 'approved' | 'rejected';
  rejection_reason?: string | null;
}

interface CourseApprovalListProps {
  courses: CourseApprovalItem[];
  onStatusChange?: () => void;
}

const MAX_REJECTION_REASON_LENGTH = 1000;

interface RejectionReasonModalProps {
  course: CourseApprovalItem;
  onClose: () => void;
  onConfirm: (reason: string) => void;
  isSubmitting: boolean;
  error?: string | null;
}

const RejectionReasonModal: React.FC<RejectionReasonModalProps> = ({
  course,
  onClose,
  onConfirm,
  isSubmitting,
  error,
}) => {
  const [reason, setReason] = useState('');
  const [touched, setTouched] = useState(false);

  const trimmed = reason.trim();
  const isValid = trimmed.length >= 1 && trimmed.length <= MAX_REJECTION_REASON_LENGTH;
  const showValidationError = touched && !isValid;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!isValid) return;
    onConfirm(trimmed);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      role="dialog"
      aria-modal="true"
      aria-labelledby="rejection-reason-title"
    >
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-lg rounded-lg bg-white p-6 shadow-xl"
      >
        <h2 id="rejection-reason-title" className="text-lg font-semibold text-gray-900">
          Reject course
        </h2>
        <p className="mt-1 text-sm text-gray-600">
          Provide a reason for rejecting <span className="font-medium">{course.title}</span>. The
          instructor will receive this reason by email.
        </p>

        <div className="mt-4">
          <label htmlFor="rejection-reason" className="block text-sm font-medium text-gray-700">
            Rejection reason <span className="text-red-600">*</span>
          </label>
          <textarea
            id="rejection-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onBlur={() => setTouched(true)}
            rows={4}
            maxLength={MAX_REJECTION_REASON_LENGTH}
            placeholder="Explain what changes are needed before this course can be approved..."
            className={`mt-1 w-full rounded-md border px-3 py-2 text-sm focus:outline-none focus:ring-2 ${
              showValidationError
                ? 'border-red-500 focus:ring-red-500'
                : 'border-gray-300 focus:ring-blue-500'
            }`}
            aria-invalid={showValidationError}
            aria-describedby="rejection-reason-help"
            disabled={isSubmitting}
          />
          <div className="mt-1 flex items-center justify-between text-xs">
            <span id="rejection-reason-help" className="text-gray-500">
              {showValidationError
                ? 'A rejection reason is required.'
                : 'Required. 1–1000 characters.'}
            </span>
            <span
              className={
                reason.length > MAX_REJECTION_REASON_LENGTH ? 'text-red-600' : 'text-gray-500'
              }
            >
              {reason.length}/{MAX_REJECTION_REASON_LENGTH}
            </span>
          </div>
        </div>

        {error && (
          <p className="mt-3 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">
            {error}
          </p>
        )}

        <div className="mt-6 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!isValid || isSubmitting}
            className="rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSubmitting ? 'Rejecting...' : 'Confirm rejection'}
          </button>
        </div>
      </form>
    </div>
  );
};

const CourseApprovalList: React.FC<CourseApprovalListProps> = ({ courses, onStatusChange }) => {
  const queryClient = useQueryClient();
  const [rejectingCourse, setRejectingCourse] = useState<CourseApprovalItem | null>(null);
  const [rejectionError, setRejectionError] = useState<string | null>(null);

  const updateStatus = useMutation({
    mutationFn: async ({
      courseId,
      status,
      rejection_reason,
    }: {
      courseId: string;
      status: 'approved' | 'rejected';
      rejection_reason?: string;
    }) => {
      const { data } = await api.put(`/api/v1/admin/courses/${courseId}/status`, {
        status,
        ...(rejection_reason ? { rejection_reason } : {}),
      });
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin', 'courses'] });
      onStatusChange?.();
    },
  });

  const handleApprove = (course: CourseApprovalItem) => {
    setRejectionError(null);
    updateStatus.mutate({ courseId: course.id, status: 'approved' });
  };

  const handleRejectClick = (course: CourseApprovalItem) => {
    setRejectionError(null);
    setRejectingCourse(course);
  };

  const handleConfirmRejection = (reason: string) => {
    if (!rejectingCourse) return;
    setRejectionError(null);
    updateStatus.mutate(
      {
        courseId: rejectingCourse.id,
        status: 'rejected',
        rejection_reason: reason,
      },
      {
        onSuccess: () => {
          setRejectingCourse(null);
        },
        onError: (err: unknown) => {
          const message =
            (err as { response?: { data?: { message?: string } } })?.response?.data?.message ??
            'Failed to reject course. Please try again.';
          setRejectionError(message);
        },
      },
    );
  };

  if (!courses || courses.length === 0) {
    return (
      <div className="rounded-lg border border-gray-200 p-8 text-center text-sm text-gray-500">
        No courses awaiting approval.
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-lg border border-gray-200">
      <table className="min-w-full divide-y divide-gray-200">
        <thead className="bg-gray-50">
          <tr>
            <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-gray-500">
              Course
            </th>
            <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-gray-500">
              Instructor
            </th>
            <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-gray-500">
              Status
            </th>
            <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wider text-gray-500">
              Actions
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-200 bg-white">
          {courses.map((course) => (
            <tr key={course.id}>
              <td className="px-4 py-3 text-sm font-medium text-gray-900">{course.title}</td>
              <td className="px-4 py-3 text-sm text-gray-600">{course.instructorName ?? '—'}</td>
              <td className="px-4 py-3 text-sm">
                <span
                  className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${
                    course.status === 'approved'
                      ? 'bg-green-100 text-green-800'
                      : course.status === 'rejected'
                        ? 'bg-red-100 text-red-800'
                        : 'bg-yellow-100 text-yellow-800'
                  }`}
                >
                  {course.status}
                </span>
                {course.status === 'rejected' && course.rejection_reason && (
                  <p className="mt-1 max-w-xs truncate text-xs text-gray-500" title={course.rejection_reason}>
                    {course.rejection_reason}
                  </p>
                )}
              </td>
              <td className="px-4 py-3 text-right text-sm">
                {course.status === 'pending' && (
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => handleApprove(course)}
                      disabled={updateStatus.isPending}
                      className="rounded-md bg-green-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-green-700 disabled:opacity-50"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRejectClick(course)}
                      disabled={updateStatus.isPending}
                      className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                    >
                      Reject
                    </button>
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {rejectingCourse && (
        <RejectionReasonModal
          course={rejectingCourse}
          onClose={() => {
            setRejectingCourse(null);
            setRejectionError(null);
          }}
          onConfirm={handleConfirmRejection}
          isSubmitting={updateStatus.isPending}
          error={rejectionError}
        />
      )}
    </div>
  );
};

export default CourseApprovalList;
