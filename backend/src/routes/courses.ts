import { Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';

const router = Router();
const prisma = new PrismaClient();

/**
 * GET /api/v1/courses/:id
 * Returns the course with its latestVersion so the frontend can compare
 * against the student's enrolled version and show an upgrade banner.
 */
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const courseId = Number(req.params.id);
    if (Number.isNaN(courseId)) {
      return res.status(400).json({ error: 'Invalid course id' });
    }

    const course = await prisma.course.findUnique({
      where: { id: courseId },
      include: {
        versions: {
          orderBy: { versionNumber: 'desc' },
          take: 1,
        },
      },
    });

    if (!course) {
      return res.status(404).json({ error: 'Course not found' });
    }

    const latestVersion = course.versions[0]?.versionNumber ?? course.version ?? 1;

    return res.json({
      ...course,
      latestVersion,
    });
  } catch (err) {
    console.error('Failed to fetch course', err);
    return res.status(500).json({ error: 'Failed to fetch course' });
  }
});

/**
 * POST /api/v1/enrollments/:id/upgrade
 * Migrates an enrollment to the latest course version, preserving completed
 * lesson markers where lesson IDs match between versions.
 */
router.post('/enrollments/:id/upgrade', async (req: Request, res: Response) => {
  try {
    const enrollmentId = Number(req.params.id);
    if (Number.isNaN(enrollmentId)) {
      return res.status(400).json({ error: 'Invalid enrollment id' });
    }

    const enrollment = await prisma.enrollment.findUnique({
      where: { id: enrollmentId },
      include: {
        course: {
          include: {
            versions: {
              orderBy: { versionNumber: 'desc' },
              take: 1,
            },
          },
        },
        completedLessons: true,
      },
    });

    if (!enrollment) {
      return res.status(404).json({ error: 'Enrollment not found' });
    }

    const latestVersion =
      enrollment.course.versions[0]?.versionNumber ?? enrollment.course.version ?? 1;

    if (enrollment.version >= latestVersion) {
      return res.json({
        enrollment,
        upgraded: false,
        latestVersion,
      });
    }

    const latestLessons = await prisma.lesson.findMany({
      where: { courseId: enrollment.courseId, versionNumber: latestVersion },
      select: { id: true },
    });
    const latestLessonIds = new Set(latestLessons.map((l) => l.id));

    const preservedLessonIds = enrollment.completedLessons
      .map((cl) => cl.lessonId)
      .filter((lessonId) => latestLessonIds.has(lessonId));

    const updated = await prisma.$transaction(async (tx) => {
      await tx.completedLesson.deleteMany({
        where: { enrollmentId: enrollment.id },
      });

      if (preservedLessonIds.length > 0) {
        await tx.completedLesson.createMany({
          data: preservedLessonIds.map((lessonId) => ({
            enrollmentId: enrollment.id,
            lessonId,
          })),
        });
      }

      return tx.enrollment.update({
        where: { id: enrollment.id },
        data: { version: latestVersion },
        include: { completedLessons: true },
      });
    });

    return res.json({
      enrollment: updated,
      upgraded: true,
      latestVersion,
      preservedLessonIds,
    });
  } catch (err) {
    console.error('Failed to upgrade enrollment', err);
    return res.status(500).json({ error: 'Failed to upgrade enrollment' });
  }
});

export default router;
