import { DataSource } from 'typeorm';
import { User, UserRole } from '../../src/users/user.entity';

/**
 * Deterministic seed data shared by the e2e suites.
 * Tests may rely on these records existing at the start of every test.
 */
export const SEED_USERS = {
  admin: {
    email: 'seed-admin@example.com',
    username: 'seed-admin',
    passwordHash: 'not-a-real-hash',
    role: UserRole.ADMIN,
    isEmailVerified: true,
  },
} satisfies Record<string, Partial<User>>;

/** Drops and recreates the schema so no state leaks between tests. */
export async function resetDatabase(dataSource: DataSource): Promise<void> {
  await dataSource.synchronize(true);
}

/** Inserts the deterministic seed records. */
export async function seedDatabase(dataSource: DataSource): Promise<void> {
  const userRepo = dataSource.getRepository(User);
  await userRepo.save(Object.values(SEED_USERS).map((u) => userRepo.create(u)));
}

/** Resets then seeds; call from `beforeEach` for order-independent tests. */
export async function resetAndSeed(dataSource: DataSource): Promise<void> {
  await resetDatabase(dataSource);
  await seedDatabase(dataSource);
}

export type ModerationItemStatus = 'active' | 'flagged' | 'removed' | 'reinstated';

export type ModerationDecisionStatus = 'pending' | 'upheld' | 'overturned';

export type AppealState = 'none' | 'submitted' | 'approved' | 'rejected';

export interface SeedModerationItemInput {
  ownerId: string;
  content?: string;
  status?: ModerationItemStatus;
  flaggedAt?: Date;
}

export interface SeedModerationDecisionInput {
  itemId: string;
  moderatorId: string;
  reason?: string;
  status?: ModerationDecisionStatus;
  appealState?: AppealState;
  decidedAt?: Date;
}

export interface SeededModerationItem {
  id: string;
  ownerId: string;
  content: string;
  status: ModerationItemStatus;
  flaggedAt: Date | null;
}

export interface SeededModerationDecision {
  id: string;
  itemId: string;
  moderatorId: string;
  reason: string;
  status: ModerationDecisionStatus;
  appealState: AppealState;
  decidedAt: Date;
}

/**
 * Creates a moderation item (e.g. a post) owned by the given user.
 * Defaults to a flagged item so appeal flows can be exercised immediately.
 */
export async function seedModerationItem(
  dataSource: DataSource,
  input: SeedModerationItemInput,
): Promise<SeededModerationItem> {
  const repo = dataSource.getRepository('ModerationItem');
  const item = repo.create({
    ownerId: input.ownerId,
    content: input.content ?? 'seed moderation content',
    status: input.status ?? 'flagged',
    flaggedAt: input.flaggedAt ?? new Date(),
  });
  const saved = await repo.save(item);
  return saved as unknown as SeededModerationItem;
}

/**
 * Creates a moderation decision against an existing moderation item.
 * Defaults to an upheld decision with no appeal submitted yet.
 */
export async function seedModerationDecision(
  dataSource: DataSource,
  input: SeedModerationDecisionInput,
): Promise<SeededModerationDecision> {
  const repo = dataSource.getRepository('ModerationDecision');
  const decision = repo.create({
    itemId: input.itemId,
    moderatorId: input.moderatorId,
    reason: input.reason ?? 'seed moderation reason',
    status: input.status ?? 'upheld',
    appealState: input.appealState ?? 'none',
    decidedAt: input.decidedAt ?? new Date(),
  });
  const saved = await repo.save(decision);
  return saved as unknown as SeededModerationDecision;
}

/**
 * Convenience helper: seeds a flagged item owned by `ownerId` together with a
 * moderation decision against it, returning both records.
 */
export async function seedFlaggedPostWithDecision(
  dataSource: DataSource,
  input: {
    ownerId: string;
    moderatorId: string;
    content?: string;
    reason?: string;
    status?: ModerationDecisionStatus;
    appealState?: AppealState;
  },
): Promise<{
  item: SeededModerationItem;
  decision: SeededModerationDecision;
}> {
  const item = await seedModerationItem(dataSource, {
    ownerId: input.ownerId,
    content: input.content,
    status: 'flagged',
  });
  const decision = await seedModerationDecision(dataSource, {
    itemId: item.id,
    moderatorId: input.moderatorId,
    reason: input.reason,
    status: input.status,
    appealState: input.appealState,
  });
  return { item, decision };
}