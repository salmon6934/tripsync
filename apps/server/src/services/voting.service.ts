import { eq, and, count, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { isUniqueViolation } from '../db/errors.js';
import { votes, voteOptions, voteResponses, days } from '../db/schema.js';
import { ErrorCodes } from '@tripsync/shared';
import { createBlock, CreateBlockInput } from './itinerary.service.js';
import { logActivityAndBroadcast } from './activity-feed.service.js';

// ─── Poll Creation ───────────────────────────────────────────────────────────

export interface CreatePollOption {
  title: string;
  description?: string | null;
  link?: string | null;
  imageUrl?: string | null;
}

/**
 * Creates a new poll (vote) for a trip.
 * Validates that at least 2 options are provided.
 */
export async function createPoll(
  tripId: string,
  userId: string,
  question: string,
  options: CreatePollOption[]
) {
  if (options.length < 2) {
    return { error: ErrorCodes.VOTE_INSUFFICIENT_OPTIONS };
  }

  const { vote, insertedOptions } = await db.transaction(async (tx) => {
    const [createdVote] = await tx
      .insert(votes)
      .values({
        tripId,
        question,
        createdBy: userId,
      })
      .returning();

    const optionRows = options.map((opt) => ({
      voteId: createdVote.id,
      title: opt.title,
      description: opt.description ?? null,
      link: opt.link ?? null,
      imageUrl: opt.imageUrl ?? null,
    }));

    const createdOptions = await tx
      .insert(voteOptions)
      .values(optionRows)
      .returning();

    return { vote: createdVote, insertedOptions: createdOptions };
  });

  // Log activity + broadcast a live feed entry (non-blocking)
  logActivityAndBroadcast(tripId, userId, 'created', 'vote', vote.id, {
    title: question,
  }).catch(() => {});

  return { vote, options: insertedOptions };
}

/**
 * Fetches a single poll by ID. Returns null if not found.
 */
export async function getPollById(voteId: string) {
  const [poll] = await db.select().from(votes).where(eq(votes.id, voteId));
  return poll ?? null;
}

// ─── Cast Vote ───────────────────────────────────────────────────────────────

/**
 * Casts a vote on a poll option.
 * Checks that user hasn't already voted, poll is not resolved, and option belongs to the poll.
 */
export async function castVote(
  voteId: string,
  optionId: string,
  userId: string,
  tripId?: string
) {
  // Check if poll exists and belongs to the expected trip
  const [poll] = await db
    .select()
    .from(votes)
    .where(tripId ? and(eq(votes.id, voteId), eq(votes.tripId, tripId)) : eq(votes.id, voteId));

  if (!poll) {
    return { error: 'VOTE_NOT_FOUND' };
  }

  if (poll.isResolved) {
    return { error: ErrorCodes.VOTE_POLL_RESOLVED };
  }

  // Verify the option belongs to this poll
  const [option] = await db
    .select({ id: voteOptions.id })
    .from(voteOptions)
    .where(and(eq(voteOptions.id, optionId), eq(voteOptions.voteId, voteId)));

  if (!option) {
    return { error: 'OPTION_NOT_FOUND' };
  }

  // Check if user already voted
  const alreadyVoted = await hasUserVoted(voteId, userId);
  if (alreadyVoted) {
    return { error: ErrorCodes.VOTE_ALREADY_CAST };
  }

  // Insert vote response (unique index guards concurrent duplicate votes)
  let response: typeof voteResponses.$inferSelect;
  try {
    const [inserted] = await db
      .insert(voteResponses)
      .values({
        voteId,
        optionId,
        userId,
      })
      .returning();
    response = inserted;
  } catch (err) {
    if (isUniqueViolation(err)) {
      return { error: ErrorCodes.VOTE_ALREADY_CAST };
    }
    throw err;
  }

  // Log activity + broadcast a live feed entry (non-blocking)
  logActivityAndBroadcast(poll.tripId, userId, 'voted', 'vote', voteId, {
    title: poll.question,
  }).catch(() => {});

  return { response };
}

// ─── Has User Voted ──────────────────────────────────────────────────────────

/**
 * Checks if a user has already voted on a specific poll.
 */
export async function hasUserVoted(voteId: string, userId: string): Promise<boolean> {
  const existing = await db
    .select()
    .from(voteResponses)
    .where(and(eq(voteResponses.voteId, voteId), eq(voteResponses.userId, userId)));

  return existing.length > 0;
}

// ─── Get Tallies ─────────────────────────────────────────────────────────────

/**
 * Gets vote tallies for each option in a poll.
 * Returns an array of { optionId, count } objects.
 */
export async function getTallies(voteId: string) {
  const results = await db
    .select({
      optionId: voteResponses.optionId,
      count: count(voteResponses.id),
    })
    .from(voteResponses)
    .where(eq(voteResponses.voteId, voteId))
    .groupBy(voteResponses.optionId);

  return results;
}

// ─── Resolve Poll ────────────────────────────────────────────────────────────

/**
 * Resolves a poll by marking it as resolved and setting the winning option.
 * Only the trip owner or the poll creator is authorized to resolve.
 */
export async function resolvePoll(
  voteId: string,
  winningOptionId: string,
  userId: string,
  actorRole?: string,
  tripId?: string
) {
  const [poll] = await db
    .select()
    .from(votes)
    .where(tripId ? and(eq(votes.id, voteId), eq(votes.tripId, tripId)) : eq(votes.id, voteId));

  if (!poll) {
    return { error: 'VOTE_NOT_FOUND' };
  }

  if (actorRole !== 'owner' && poll.createdBy !== userId) {
    return { error: ErrorCodes.TRIP_PERMISSION_DENIED };
  }

  if (poll.isResolved) {
    return { error: ErrorCodes.VOTE_POLL_RESOLVED };
  }

  // Verify winning option belongs to this poll
  const [option] = await db
    .select({ id: voteOptions.id })
    .from(voteOptions)
    .where(and(eq(voteOptions.id, winningOptionId), eq(voteOptions.voteId, voteId)));

  if (!option) {
    return { error: 'OPTION_NOT_FOUND' };
  }

  const [updated] = await db
    .update(votes)
    .set({
      isResolved: true,
      winningOptionId,
    })
    .where(eq(votes.id, voteId))
    .returning();

  // Log activity + broadcast a live feed entry (non-blocking)
  logActivityAndBroadcast(poll.tripId, userId, 'resolved', 'vote', voteId, {
    title: poll.question,
  }).catch(() => {});

  return { vote: updated };
}

// ─── Add Winner to Itinerary ─────────────────────────────────────────────────

/**
 * Creates an ActivityBlock from the winning option's data.
 * Verifies the target day belongs to the poll's trip.
 */
export async function addWinnerToItinerary(voteId: string, dayId: string, actorId?: string) {
  // Get the poll and winning option
  const [poll] = await db
    .select()
    .from(votes)
    .where(eq(votes.id, voteId));

  if (!poll) {
    return { error: 'VOTE_NOT_FOUND' };
  }

  if (!poll.winningOptionId) {
    return { error: 'VOTE_NOT_RESOLVED' };
  }

  const [targetDay] = await db
    .select({ id: days.id })
    .from(days)
    .where(and(eq(days.id, dayId), eq(days.tripId, poll.tripId)));

  if (!targetDay) {
    return { error: 'DAY_NOT_FOUND' };
  }

  const [winningOption] = await db
    .select()
    .from(voteOptions)
    .where(and(eq(voteOptions.id, poll.winningOptionId), eq(voteOptions.voteId, voteId)));

  if (!winningOption) {
    return { error: 'OPTION_NOT_FOUND' };
  }

  // Create an activity block from the winning option
  const blockInput: CreateBlockInput = {
    title: winningOption.title,
    description: winningOption.description ?? null,
    category: 'activity',
    dayId,
  };

  const block = await createBlock(dayId, poll.tripId, blockInput, actorId ?? poll.createdBy);
  if (!block) {
    return { error: 'DAY_NOT_FOUND' };
  }
  return { block };
}

// ─── Delete Poll ─────────────────────────────────────────────────────────────

/**
 * Deletes a poll and all associated options/responses (cascade).
 * Scoped to tripId when supplied to prevent cross-trip IDOR.
 */
export async function deletePoll(voteId: string, tripId?: string) {
  const filter = tripId ? and(eq(votes.id, voteId), eq(votes.tripId, tripId)) : eq(votes.id, voteId);
  const [poll] = await db
    .select()
    .from(votes)
    .where(filter);

  if (!poll) {
    return { error: 'VOTE_NOT_FOUND' };
  }

  await db.delete(votes).where(filter);

  return { deleted: true, tripId: poll.tripId };
}

// ─── List Polls ──────────────────────────────────────────────────────────────

/**
 * Lists all polls for a trip with their options, vote tallies, and the
 * requesting user's selected option ID (`userOptionId`, or `null`).
 */
export async function listPolls(tripId: string, userId?: string) {
  const allVotes = await db
    .select()
    .from(votes)
    .where(eq(votes.tripId, tripId));

  if (allVotes.length === 0) {
    return [];
  }

  const voteIds = allVotes.map((v) => v.id);

  const [allOptions, allResponses] = await Promise.all([
    db.select().from(voteOptions).where(inArray(voteOptions.voteId, voteIds)),
    db.select().from(voteResponses).where(inArray(voteResponses.voteId, voteIds)),
  ]);

  const optionsByVote = new Map<string, typeof allOptions>();
  for (const opt of allOptions) {
    const list = optionsByVote.get(opt.voteId) ?? [];
    list.push(opt);
    optionsByVote.set(opt.voteId, list);
  }

  const countsByVote = new Map<string, Map<string, number>>();
  const userChoiceByVote = new Map<string, string>();
  for (const resp of allResponses) {
    let voteCounts = countsByVote.get(resp.voteId);
    if (!voteCounts) {
      voteCounts = new Map<string, number>();
      countsByVote.set(resp.voteId, voteCounts);
    }
    voteCounts.set(resp.optionId, (voteCounts.get(resp.optionId) ?? 0) + 1);

    if (userId && resp.userId === userId) {
      userChoiceByVote.set(resp.voteId, resp.optionId);
    }
  }

  return allVotes.map((vote) => {
    const voteCounts = countsByVote.get(vote.id);
    const tallies = voteCounts
      ? Array.from(voteCounts.entries()).map(([optionId, tallyCount]) => ({
          optionId,
          count: tallyCount,
        }))
      : [];

    return {
      ...vote,
      options: optionsByVote.get(vote.id) ?? [],
      tallies,
      userOptionId: userChoiceByVote.get(vote.id) ?? null,
    };
  });
}
