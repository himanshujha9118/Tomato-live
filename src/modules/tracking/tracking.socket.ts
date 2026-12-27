import { Server as HttpServer } from 'http';
import { Role } from '@prisma/client';
import { Server as SocketIOServer, Socket } from 'socket.io';
import { AppError } from '../../common/errors/AppError';
import { AuthUserPayload, verifyAccessToken } from '../../common/middleware/auth';
import { logger } from '../../config/logger';
import { createRedisClient } from '../../config/redis';
import {
  OrderTrackingEvent,
  PROCESS_SOURCE_ID,
  REALTIME_CHANNEL,
  notificationsService,
} from '../notifications/notifications.service';
import { trackingService } from './tracking.service';

interface AuthenticatedSocket extends Socket {
  data: {
    user?: AuthUserPayload;
  };
}

function extractOrderId(payload: unknown): string | null {
  if (typeof payload === 'string' && payload.trim()) {
    return payload.trim();
  }
  if (payload && typeof payload === 'object' && 'orderId' in payload) {
    const id = (payload as { orderId?: unknown }).orderId;
    if (typeof id === 'string' && id.trim()) {
      return id.trim();
    }
  }
  return null;
}

export function attachTrackingSocketServer(
  httpServer: HttpServer,
  options: { enableRedisPubSub?: boolean } = {}
): { io: SocketIOServer; close: () => Promise<void> } {
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
    },
  });

  io.use((socket: AuthenticatedSocket, next) => {
    const authToken =
      (socket.handshake.auth?.token as string | undefined) ??
      (typeof socket.handshake.query?.token === 'string'
        ? socket.handshake.query.token
        : undefined);

    const headerAuth = socket.handshake.headers.authorization;
    const rawToken =
      authToken ??
      (headerAuth && headerAuth.startsWith('Bearer ')
        ? headerAuth.slice('Bearer '.length).trim()
        : undefined);

    if (!rawToken) {
      next(new Error('Authentication token required'));
      return;
    }

    try {
      socket.data.user = verifyAccessToken(rawToken);
      next();
    } catch {
      next(new Error('Invalid authentication token'));
    }
  });

  io.on('connection', (socket: AuthenticatedSocket) => {
    const user = socket.data.user!;
    if (user.role === Role.RIDER && user.riderId) {
      socket.join(`rider:${user.riderId}`);
    }

    socket.on('order:subscribe', async (payload: unknown, ack?: (resp: unknown) => void) => {
      const orderId = extractOrderId(payload);
      if (!orderId) {
        const errResp = { ok: false, error: { code: 'VALIDATION_ERROR', message: 'orderId is required' } };
        socket.emit('tracking:error', errResp.error);
        ack?.(errResp);
        return;
      }

      try {
        const snapshot = await trackingService.getOrderTrackingSnapshot(user, orderId);
        await socket.join(`order:${orderId}`);

        // Emit initial tracking snapshot upon subscription / reconnection
        socket.emit('order:status', {
          orderId: snapshot.orderId,
          status: snapshot.status,
          timestamp: snapshot.timestamp,
        });
        socket.emit('order:eta', {
          orderId: snapshot.orderId,
          ...snapshot.eta,
        });
        if (snapshot.rider && snapshot.rider.latitude !== null) {
          socket.emit('rider:location', {
            orderId: snapshot.orderId,
            riderId: snapshot.rider.id,
            status: snapshot.status,
            latitude: snapshot.rider.latitude,
            longitude: snapshot.rider.longitude,
            timestamp: snapshot.rider.updatedAt,
            eta: snapshot.eta,
          });
        }

        ack?.({ ok: true, snapshot });
      } catch (err) {
        const errorBody =
          err instanceof AppError
            ? { code: err.code, message: err.message }
            : { code: 'TRACKING_SUBSCRIBE_FAILED', message: 'Failed to subscribe to order' };
        socket.emit('tracking:error', errorBody);
        ack?.({ ok: false, error: errorBody });
      }
    });

    socket.on('order:unsubscribe', async (payload: unknown, ack?: (resp: unknown) => void) => {
      const orderId = extractOrderId(payload);
      if (orderId) {
        await socket.leave(`order:${orderId}`);
      }
      ack?.({ ok: true });
    });
  });

  const dispatchToRooms = (event: OrderTrackingEvent) => {
    if (event.type === 'rider:offer' && event.riderId) {
      io.to(`rider:${event.riderId}`).emit('rider:offer', event.payload);
      return;
    }
    if (event.orderId) {
      io.to(`order:${event.orderId}`).emit(event.type, event.payload);
    }
  };

  const localListener = (event: OrderTrackingEvent) => {
    dispatchToRooms(event);
  };
  notificationsService.on('realtime', localListener);

  let subscriber: ReturnType<typeof createRedisClient> | null = null;
  if (options.enableRedisPubSub) {
    subscriber = createRedisClient('socket-sub');
    subscriber.subscribe(REALTIME_CHANNEL).catch((err) => {
      logger.error({ err: (err as Error).message }, 'Failed to subscribe Socket.IO bridge to Redis');
    });
    subscriber.on('message', (_channel, message) => {
      try {
        const event = JSON.parse(message) as OrderTrackingEvent;
        if (event.sourceId === PROCESS_SOURCE_ID) return;
        dispatchToRooms(event);
      } catch {
        // Ignore malformed messages
      }
    });
  }

  return {
    io,
    close: async () => {
      notificationsService.off('realtime', localListener);
      if (subscriber) {
        await subscriber.quit();
      }
      await new Promise<void>((resolve) => {
        io.close(() => resolve());
      });
    },
  };
}
