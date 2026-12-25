import type { Meta, StoryObj } from '@storybook/react';
import { CourseCard } from './CourseCard';
import { CourseCardSkeleton } from './CourseCardSkeleton';

const meta = {
  title: 'Courses/CourseCardSkeleton',
  component: CourseCardSkeleton,
  parameters: {
    layout: 'padded',
  },
  tags: ['autodocs'],
} satisfies Meta<typeof CourseCardSkeleton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: (args) => (
    <div className="w-80">
      <CourseCardSkeleton {...args} />
    </div>
  ),
};

/** Matches the dashboard's "Recently Accessed" tile. */
export const Compact: Story = {
  ...Default,
  args: { variant: 'compact' },
};

/** Skeleton next to a loaded card, to check that their dimensions match. */
export const ComparedWithCourseCard: Story = {
  render: () => (
    <div className="flex items-start gap-4">
      <div className="w-80">
        <CourseCardSkeleton />
      </div>
      <div className="w-80">
        <CourseCard
          course={{
            id: 'stellar-101',
            title: 'Stellar Fundamentals',
            level: 'beginner',
            language: 'EN',
            durationHours: 8,
            price: 0,
            rating: 4.7,
            description:
              'Learn the fundamentals of the Stellar network, including accounts, assets, and Soroban smart contracts.',
            thumbnailUrl: 'https://placehold.co/400x144?text=Stellar+101',
          }}
        />
      </div>
    </div>
  ),
};
