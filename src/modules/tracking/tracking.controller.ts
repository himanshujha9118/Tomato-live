import { NextFunction, Request, Response } from 'express';
import { OrderTrackingEvent, notificationsService } from '../notifications/notifications.service';
import { trackingService } from './tracking.service';

export class TrackingController {
  async trackOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const orderId = req.params.id;
      const snapshot = await trackingService.getOrderTrackingSnapshot(req.user!, orderId);

      const wantsSse =
        req.headers.accept?.includes('text/event-stream') || req.query.stream === 'sse';

      if (!wantsSse) {
        res.status(200).json(snapshot);
        return;
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();

      const writeEvent = (eventName: string, data: unknown) => {
        res.write(`event: ${eventName}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      writeEvent('order:status', {
        orderId: snapshot.orderId,
        status: snapshot.status,
        timestamp: snapshot.timestamp,
      });
      writeEvent('order:eta', {
        orderId: snapshot.orderId,
        ...snapshot.eta,
      });
      if (snapshot.rider && snapshot.rider.latitude !== null) {
        writeEvent('rider:location', {
          orderId: snapshot.orderId,
          riderId: snapshot.rider.id,
          latitude: snapshot.rider.latitude,
          longitude: snapshot.rider.longitude,
          timestamp: snapshot.rider.updatedAt,
          eta: snapshot.eta,
        });
      }

      const listener = (event: OrderTrackingEvent) => {
        if (event.orderId !== orderId) return;
        writeEvent(event.type, event.payload);
      };

      notificationsService.on('realtime', listener);

      const heartbeat = setInterval(() => {
        res.write(': heartbeat\n\n');
      }, 15_000);

      req.on('close', () => {
        clearInterval(heartbeat);
        notificationsService.off('realtime', listener);
        res.end();
      });
    } catch (err) {
      next(err);
    }
  }
}

export const trackingController = new TrackingController();
