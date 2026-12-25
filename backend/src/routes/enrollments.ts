import { Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';

const router = Router();
const prisma = new PrismaClient();

/**
 * POST /api/v1/enrollments/:id/upgrade
 * Migrates an enrollment to the latest version of its course, preserving
 * completed lesson markers where lesson IDs match between versions.
 */
router.post('/:id/upgrade', async (req: Request, res: Response) => {
  const enrollmentId = Number(req.params.id);

  if (!Number.isInteger(enrollmentId) || enrollmentId <= 0) {
    return res.status(400).json({ error: 'Invalid enrollment id' });
  }

  try {
    const enrollment = await prisma.enrollment.findUnique({
      where: { id: enrollmentId },
      include: {
        course: true,
        completedLessons: true,
      },
    });

    if (!enrollment) {
      return res.status(404).json({ error: 'Enrollment not found' });
    }

    const latestVersion = enrollment.course.latestVersion ?? enrollment.course.version;

    if (enrollment.version >= latestVersion) {
      return res.status(200).json({
        enrollment,
        upgraded: false,
        message: 'Enrollment is already on the latest version',
      });
    }

    // Collect lesson IDs that exist in the latest course version so we only
    // carry over completed markers for lessons that still exist.
    const latestLessons = await prisma.lesson.findMany({
      where: {
        courseId: enrollment.courseId,
        version: latestVersion,
      },
      select: { id: true },
    });

    const latestLessonIds = new Set(latestLessons.map((lesson) => lesson.id));

    const preservedLessonIds = enrollment.completedLessons
      .map((completed) => completed.lessonId)
      .filter((lessonId) => latestLessonIds.has(lessonId));

    const updatedEnrollment = await prisma.$transaction(async (tx) => {
      // Remove completed markers that no longer map to a lesson in the latest version.
      await tx.completedLesson.deleteMany({
        where: {
          enrollmentId,
          lessonId: { notIn: preservedLessonIds },
        },
      });

      return tx.enrollment.update({
        where: { id: enrollmentId },
        data: { version: latestVersion },
        include: {
          course: true,
          completedLessons: true,
        },
      });
    });

    return res.status(200).json({
      enrollment: updatedEnrollment,
      upgraded: true,
      preservedLessonIds,
    });
  } catch (error) {
    console.error('Failed to upgrade enrollment:', error);
    return res.status(500).json({ error: 'Failed to upgrade enrollment' });
  }
});

export default router;
