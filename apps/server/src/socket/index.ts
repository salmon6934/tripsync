import { Server as SocketIOServer } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Server as HttpServer } from 'http';
import { Redis } from 'ioredis';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import { env } from '../config/env.js';
import { JWT_SECRET, AuthPayload } from '../middleware/auth.js';
import { registerBlockHandlers } from './blocks.js';
import { registerPresenceHandlers } from './presence.js';
import * as presenceService from '../services/presence.service.js';
import { getMembership } from '../services/trip.service.js';
import { uuidSchema } from '../validation/schemas.js';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';

/**
 * Checks whether `userId` still has at least one other active socket in `tripId`
 * (locally or across cluster nodes) so multi-tab sessions don't mark a user offline
 * when only one tab closes.
 */
async function hasOtherSocketInTrip(
  io: SocketIOServer,
  tripId: string,
  userId: string,
  excludingSocketId: string
): Promise<boolean> {
  const room = io.sockets.adapter.rooms.get(`trip:${tripId}`);
  if (room) {
    for (const sid of room) {
      if (sid !== excludingSocketId && io.sockets.sockets.get(sid)?.data.userId === userId) {
        return true;
      }
    }
  }
  try {
    const sockets = await io.in(`trip:${tripId}`).fetchSockets();
    return sockets.some((s) => s.id !== excludingSocketId && s.data.userId === userId);
  } catch {
    return false;
  }
}

const socketAdapterClients = new WeakMap<SocketIOServer, [Redis, Redis]>();

/**
 * Gracefully closes Socket.io and quits its Redis adapter pub/sub clients.
 */
export async function closeSocketServer(io: SocketIOServer): Promise<void> {
  await new Promise<void>((resolve) => {
    io.close(() => resolve());
  });
  const clients = socketAdapterClients.get(io);
  if (clients) {
    await Promise.allSettled(
      clients.map((c) => c.quit().catch(() => c.disconnect()))
    );
  }
}

/**
 * Initializes Socket.io server attached to the given HTTP server.
 * Configures Redis adapter for horizontal scaling and JWT auth middleware.
 */
export function initializeSocketServer(
  httpServer: HttpServer,
  redisUrl: string
): SocketIOServer {
  const allowedOrigins = env.CORS_ORIGINS;

  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: allowedOrigins || '*',
      methods: ['GET', 'POST'],
      credentials: !!allowedOrigins, // Only set credentials when origins are explicit
    },
    transports: ['polling', 'websocket'],
  });

  // Setup Redis adapter for pub/sub across multiple server instances (supports rediss:// for Upstash)
  const redisOptions = redisUrl.startsWith('rediss://') ? { tls: {} } : {};
  const pubClient = new Redis(redisUrl, redisOptions);
  const subClient = pubClient.duplicate();

  // Handle Redis connection errors gracefully
  pubClient.on('error', (err) => {
    console.error('Redis pub client error:', err.message);
  });
  subClient.on('error', (err) => {
    console.error('Redis sub client error:', err.message);
  });

  io.adapter(createAdapter(pubClient, subClient));

  socketAdapterClients.set(io, [pubClient, subClient]);

  // Authentication middleware: validate JWT from handshake auth.token
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;

    if (!token) {
      return next(new Error('AUTH_MISSING_TOKEN'));
    }

    try {
      const payload = jwt.verify(token, JWT_SECRET) as AuthPayload;
      socket.data.userId = payload.userId;
      socket.data.email = payload.email;
      next();
    } catch (error) {
      if (error instanceof jwt.TokenExpiredError) {
        return next(new Error('AUTH_SESSION_EXPIRED'));
      }
      return next(new Error('AUTH_INVALID_TOKEN'));
    }
  });

  // Connection handler: room join/leave
  io.on('connection', (socket) => {
    const userId = socket.data.userId;

    // Join user-specific room for personal notifications
    socket.join(`user:${userId}`);

    // Client joins a trip room (membership-authorized)
    socket.on('join:trip', async (tripId: string, callback?: (response: any) => void) => {
      if (!tripId || typeof tripId !== 'string' || !uuidSchema.safeParse(tripId).success) {
        callback?.({ error: 'VALIDATION_ERROR', message: 'Invalid trip ID' });
        return;
      }

      try {
        const membership = await getMembership(tripId, userId);
        if (!membership) {
          const denied = {
            error: 'TRIP_PERMISSION_DENIED',
            message: 'You are not a member of this trip',
          };
          callback?.(denied);
          socket.emit('trip:error', denied);
          return;
        }

        // Leave previous trip room if switching trips on the same socket
        const prevTripId = socket.data.tripId as string | undefined;
        if (prevTripId && prevTripId !== tripId) {
          socket.leave(`trip:${prevTripId}`);
          if (!(await hasOtherSocketInTrip(io, prevTripId, userId, socket.id))) {
            await presenceService.leave(prevTripId, userId);
            socket.to(`trip:${prevTripId}`).emit('presence:leave', { userId });
          }
        }

        socket.join(`trip:${tripId}`);
        socket.data.tripId = tripId;
        socket.data.tripRole = membership.role;

        // Fetch user name and avatar from DB for presence
        const isSyntheticGuest =
          typeof socket.data.email === 'string' && socket.data.email.startsWith('guest_');
        let userName = isSyntheticGuest ? 'Guest' : socket.data.email || 'Unknown';
        let avatarId: number | null = null;
        try {
          const [user] = await db
            .select({ name: users.name, avatarId: users.avatarId })
            .from(users)
            .where(eq(users.id, userId));
          if (user) {
            userName = user.name;
            avatarId = user.avatarId;
          }
        } catch (err) {
          console.error('Failed to fetch user for presence:', err);
        }

        // Store name on socket data for later use
        socket.data.userName = userName;
        socket.data.avatarId = avatarId;

        // Register presence in Redis
        await presenceService.join(tripId, userId, userName, avatarId);

        // Broadcast join to others in the room
        socket.to(`trip:${tripId}`).emit('presence:join', {
          userId,
          userName,
          avatarId,
        });

        // Send current online list to the joiner
        const onlineMembers = await presenceService.getOnlineMembers(tripId);
        socket.emit('presence:online-list', onlineMembers);
        callback?.({ ok: true, role: membership.role });
      } catch (err) {
        console.error('join:trip error:', err);
        callback?.({ error: 'INTERNAL_ERROR', message: 'Failed to join trip room' });
      }
    });

    // Client explicitly leaves a trip room
    socket.on('leave:trip', async (tripId: string) => {
      if (!tripId || typeof tripId !== 'string') {
        return;
      }
      socket.leave(`trip:${tripId}`);

      if (!(await hasOtherSocketInTrip(io, tripId, userId, socket.id))) {
        await presenceService.leave(tripId, userId);
        socket.to(`trip:${tripId}`).emit('presence:leave', { userId });
      }

      if (socket.data.tripId === tripId) {
        socket.data.tripId = undefined;
        socket.data.tripRole = undefined;
      }
    });

    // Register block event handlers for real-time itinerary collaboration
    registerBlockHandlers(io, socket);

    // Register presence event handlers (heartbeat, editing, cursor)
    registerPresenceHandlers(io, socket);

    // On disconnect, cleanup presence only when user's last tab/socket leaves
    socket.on('disconnect', async () => {
      const tripId = socket.data.tripId as string | undefined;
      if (tripId) {
        if (!(await hasOtherSocketInTrip(io, tripId, userId, socket.id))) {
          await presenceService.leave(tripId, userId);
          socket.to(`trip:${tripId}`).emit('presence:leave', { userId });
        }
      }
    });
  });

  return io;
}


