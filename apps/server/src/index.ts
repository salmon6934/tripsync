import { createServer } from 'http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { client } from './db/index.js';
import { closePresenceRedis } from './services/presence.service.js';
import { closeSocketServer, initializeSocketServer } from './socket/index.js';
import { setIoInstance } from './socket/io-instance.js';

const app = createApp();
const httpServer = createServer(app);

// Initialize Socket.io with Redis adapter
const io = initializeSocketServer(httpServer, env.REDIS_URL);
setIoInstance(io);

// Start server using httpServer instead of app.listen
httpServer.listen(env.PORT, () => {
  console.log(`🚀 TripSync Server running on http://localhost:${env.PORT}`);
});

let isShuttingDown = false;

async function shutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully...`);

  const forceTimer = setTimeout(() => {
    console.error('Forced exit after shutdown timeout');
    process.exit(1);
  }, 10_000);
  forceTimer.unref();

  try {
    await closeSocketServer(io);
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
    await closePresenceRedis();
    await client.end({ timeout: 5 });
    clearTimeout(forceTimer);
    process.exit(0);
  } catch (err) {
    console.error('Error during shutdown:', err);
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

export { io };
export default app;
