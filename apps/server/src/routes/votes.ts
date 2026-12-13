import { Router, Request, Response, RequestHandler } from 'express';
import { authenticate } from '../middleware/auth.js';
import { requireRole, requireMember } from '../middleware/rbac.js';
import { validate, validateUuidParam, uuidSchema, createVoteSchema, castVoteSchema } from '../validation/schemas.js';
import {
  createPoll,
  castVote,
  resolvePoll,
  deletePoll,
  listPolls,
  getTallies,
  getPollById,
  addWinnerToItinerary,
} from '../services/voting.service.js';
import { getMembership } from '../services/trip.service.js';
import { notifyTripMembers } from '../services/notification.service.js';
import { getIoInstance } from '../socket/io-instance.js';
import { ErrorCodes } from '@tripsync/shared';

function broadcastToTrip(tripId: string, event: string, payload: Record<string, unknown>): void {
  try {
    getIoInstance().to(`trip:${tripId}`).emit(event, payload);
  } catch (err) {
    console.error(`Failed to broadcast ${event}:`, err);
  }
}

// ─── Trip-scoped vote routes (mounted on /api/trips) ─────────────────────────

export const tripVoteRoutes = Router({ mergeParams: true });

// All routes here are already behind authenticate from the trips router

/**
 * POST /api/trips/:id/votes
 * Create a new poll. Editor or Owner role required.
 */
tripVoteRoutes.post(
  '/',
  requireRole('owner', 'editor') as RequestHandler,
  validate(createVoteSchema) as RequestHandler,
  async (req: Request, res: Response) => {
    try {
      const { userId } = req.auth!;
      const tripId = req.params.id as string;
      const { question, options } = req.body;

      const result = await createPoll(tripId, userId, question, options);

      if ('error' in result) {
        if (result.error === ErrorCodes.VOTE_INSUFFICIENT_OPTIONS) {
          res.status(400).json({
            code: ErrorCodes.VOTE_INSUFFICIENT_OPTIONS,
            message: 'At least two options are required',
          });
          return;
        }
      }

      const createdVote = (result as any).vote;
      const createdOptions = (result as any).options;

      broadcastToTrip(tripId, 'vote:created', {
        vote: createdVote,
        options: createdOptions,
        userId,
      });

      notifyTripMembers(
        tripId,
        userId,
        'block_created',
        'New poll created',
        `A new poll was created: "${question}"`
      )
        .then((notifications) => {
          try {
            const io = getIoInstance();
            for (const notif of notifications) {
              io.to(`user:${notif.userId}`).emit('notification:new', notif);
            }
          } catch {
            // Socket server may not be initialized
          }
        })
        .catch(() => {});

      res.status(201).json({ vote: createdVote, options: createdOptions });
    } catch (error) {
      console.error('Create poll error:', error);
      res.status(500).json({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
      });
    }
  }
);

/**
 * GET /api/trips/:id/votes
 * List all polls for a trip. Member role required.
 */
tripVoteRoutes.get(
  '/',
  requireMember() as RequestHandler,
  async (req: Request, res: Response) => {
    try {
      const tripId = req.params.id as string;
      const { userId } = req.auth!;

      const polls = await listPolls(tripId, userId);
      res.status(200).json({ votes: polls });
    } catch (error) {
      console.error('List polls error:', error);
      res.status(500).json({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
      });
    }
  }
);

/**
 * DELETE /api/trips/:id/votes/:voteId
 * Delete a poll. Owner role required.
 */
tripVoteRoutes.delete(
  '/:voteId',
  validateUuidParam('voteId') as RequestHandler,
  requireRole('owner') as RequestHandler,
  async (req: Request, res: Response) => {
    try {
      const tripId = req.params.id as string;
      const voteId = req.params.voteId as string;

      const result = await deletePoll(voteId, tripId);

      if ('error' in result) {
        res.status(404).json({
          code: 'VOTE_NOT_FOUND',
          message: 'Poll not found',
        });
        return;
      }

      broadcastToTrip(tripId, 'vote:deleted', {
        voteId,
        userId: req.auth?.userId,
      });

      res.status(200).json({ message: 'Poll deleted successfully' });
    } catch (error) {
      console.error('Delete poll error:', error);
      res.status(500).json({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
      });
    }
  }
);

// ─── Vote-scoped routes (mounted on /api/votes) ─────────────────────────────

const votesRouter = Router();

// All vote-scoped routes require authentication and valid UUID :id
votesRouter.use(authenticate);
votesRouter.use('/:id', validateUuidParam('id') as RequestHandler);

/**
 * POST /api/votes/:id/respond
 * Cast a vote on a poll. Caller must be a member of the poll's trip.
 */
votesRouter.post(
  '/:id/respond',
  validate(castVoteSchema) as RequestHandler,
  async (req: Request, res: Response) => {
    try {
      const { userId } = req.auth!;
      const voteId = req.params.id as string;
      const { optionId } = req.body;

      const poll = await getPollById(voteId);
      if (!poll) {
        res.status(404).json({ code: 'VOTE_NOT_FOUND', message: 'Poll not found' });
        return;
      }

      const membership = await getMembership(poll.tripId, userId);
      if (!membership) {
        res.status(403).json({
          code: ErrorCodes.TRIP_PERMISSION_DENIED,
          message: 'Permission denied',
        });
        return;
      }

      const result = await castVote(voteId, optionId, userId, poll.tripId);

      if ('error' in result) {
        if (result.error === ErrorCodes.VOTE_POLL_RESOLVED) {
          res.status(400).json({
            code: ErrorCodes.VOTE_POLL_RESOLVED,
            message: 'This poll has already been resolved',
          });
          return;
        }
        if (result.error === ErrorCodes.VOTE_ALREADY_CAST) {
          res.status(409).json({
            code: ErrorCodes.VOTE_ALREADY_CAST,
            message: 'You have already voted on this poll',
          });
          return;
        }
        if (result.error === 'OPTION_NOT_FOUND') {
          res.status(400).json({
            code: 'VALIDATION_ERROR',
            message: 'Option does not belong to this poll',
          });
          return;
        }
        if (result.error === 'VOTE_NOT_FOUND') {
          res.status(404).json({
            code: 'VOTE_NOT_FOUND',
            message: 'Poll not found',
          });
          return;
        }
      }

      const tallies = await getTallies(voteId);
      broadcastToTrip(poll.tripId, 'vote:cast', {
        voteId,
        optionId,
        userId,
        tallies,
      });

      res.status(201).json({ response: (result as any).response, tallies });
    } catch (error) {
      console.error('Cast vote error:', error);
      res.status(500).json({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
      });
    }
  }
);

/**
 * GET /api/votes/:id/tallies
 * Get vote tallies for a poll. Caller must be a member of the poll's trip.
 */
votesRouter.get(
  '/:id/tallies',
  async (req: Request, res: Response) => {
    try {
      const { userId } = req.auth!;
      const voteId = req.params.id as string;

      const poll = await getPollById(voteId);
      if (!poll) {
        res.status(404).json({ code: 'VOTE_NOT_FOUND', message: 'Poll not found' });
        return;
      }

      const membership = await getMembership(poll.tripId, userId);
      if (!membership) {
        res.status(403).json({
          code: ErrorCodes.TRIP_PERMISSION_DENIED,
          message: 'Permission denied',
        });
        return;
      }

      const tallies = await getTallies(voteId);
      res.status(200).json({ tallies });
    } catch (error) {
      console.error('Get tallies error:', error);
      res.status(500).json({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
      });
    }
  }
);

/**
 * PUT /api/votes/:id/resolve
 * Resolve a poll. Trip owner or poll creator (while still a member).
 */
votesRouter.put(
  '/:id/resolve',
  async (req: Request, res: Response) => {
    try {
      const { userId } = req.auth!;
      const voteId = req.params.id as string;
      const { winningOptionId } = req.body;

      if (!winningOptionId || !uuidSchema.safeParse(winningOptionId).success) {
        res.status(400).json({
          code: 'VALIDATION_ERROR',
          message: 'Valid winningOptionId is required',
        });
        return;
      }

      const poll = await getPollById(voteId);
      if (!poll) {
        res.status(404).json({ code: 'VOTE_NOT_FOUND', message: 'Poll not found' });
        return;
      }

      const membership = await getMembership(poll.tripId, userId);
      if (!membership || (membership.role !== 'owner' && poll.createdBy !== userId)) {
        res.status(403).json({
          code: ErrorCodes.TRIP_PERMISSION_DENIED,
          message: 'Only the trip owner or poll creator can resolve this poll',
        });
        return;
      }

      const result = await resolvePoll(voteId, winningOptionId, userId, membership.role, poll.tripId);

      if ('error' in result) {
        if (result.error === 'VOTE_NOT_FOUND') {
          res.status(404).json({
            code: 'VOTE_NOT_FOUND',
            message: 'Poll not found',
          });
          return;
        }
        if (result.error === ErrorCodes.TRIP_PERMISSION_DENIED) {
          res.status(403).json({
            code: ErrorCodes.TRIP_PERMISSION_DENIED,
            message: 'Only the trip owner or poll creator can resolve this poll',
          });
          return;
        }
        if (result.error === 'OPTION_NOT_FOUND') {
          res.status(400).json({
            code: 'VALIDATION_ERROR',
            message: 'Winning option does not belong to this poll',
          });
          return;
        }
        if (result.error === ErrorCodes.VOTE_POLL_RESOLVED) {
          res.status(400).json({
            code: ErrorCodes.VOTE_POLL_RESOLVED,
            message: 'This poll has already been resolved',
          });
          return;
        }
      }

      const resolvedVote = (result as any).vote;
      broadcastToTrip(poll.tripId, 'vote:resolved', {
        voteId,
        winningOptionId,
        vote: resolvedVote,
        userId,
      });

      res.status(200).json({ vote: resolvedVote });
    } catch (error) {
      console.error('Resolve poll error:', error);
      res.status(500).json({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
      });
    }
  }
);

/**
 * POST /api/votes/:id/add-to-itinerary
 * Add the winning option to the itinerary as an activity block. Editor or Owner role required.
 */
votesRouter.post(
  '/:id/add-to-itinerary',
  async (req: Request, res: Response) => {
    try {
      const { userId } = req.auth!;
      const voteId = req.params.id as string;
      const { dayId } = req.body;

      if (!dayId || !uuidSchema.safeParse(dayId).success) {
        res.status(400).json({
          code: 'VALIDATION_ERROR',
          message: 'Valid dayId is required',
        });
        return;
      }

      const poll = await getPollById(voteId);
      if (!poll) {
        res.status(404).json({ code: 'VOTE_NOT_FOUND', message: 'Poll not found' });
        return;
      }

      const membership = await getMembership(poll.tripId, userId);
      if (!membership || !['owner', 'editor'].includes(membership.role)) {
        res.status(403).json({
          code: ErrorCodes.TRIP_PERMISSION_DENIED,
          message: 'Permission denied',
        });
        return;
      }

      const result = await addWinnerToItinerary(voteId, dayId, userId);

      if ('error' in result) {
        if (result.error === 'DAY_NOT_FOUND') {
          res.status(404).json({
            code: 'DAY_NOT_FOUND',
            message: 'Day not found in this trip',
          });
          return;
        }
        res.status(400).json({
          code: result.error,
          message: result.error === 'VOTE_NOT_RESOLVED'
            ? 'Poll has not been resolved yet'
            : 'Winning option not found',
        });
        return;
      }

      res.status(201).json({ block: (result as any).block });
    } catch (error) {
      console.error('Add winner to itinerary error:', error);
      res.status(500).json({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
      });
    }
  }
);

export default votesRouter;
