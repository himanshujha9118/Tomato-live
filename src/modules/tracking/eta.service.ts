import { OrderStatus } from '@prisma/client';
import { haversineDistanceKm } from '../../common/utils/geo';
import { env } from '../../config/env';

export interface EtaCalculationInput {
  orderStatus: OrderStatus;
  riderLat: number | null;
  riderLng: number | null;
  restaurantLat: number;
  restaurantLng: number;
  deliveryLat: number;
  deliveryLng: number;
  avgPrepMinutes?: number;
  averageSpeedKmh?: number;
}

export interface EtaResult {
  distanceKm: number;
  etaMinutes: number;
  estimatedArrivalAt: string;
  leg: 'TO_RESTAURANT_AND_CUSTOMER' | 'TO_CUSTOMER' | 'PREPARING' | 'DELIVERED';
  approximationNote: string;
}

export interface EtaProvider {
  calculateOrderEta(input: EtaCalculationInput, now?: Date): EtaResult;
}

export class HaversineEtaService implements EtaProvider {
  calculateOrderEta(input: EtaCalculationInput, now = new Date()): EtaResult {
    const speedKmh = input.averageSpeedKmh ?? env.AVERAGE_RIDER_SPEED_KMH;
    const approximationNote =
      'Estimated using straight-line Haversine distance and average rider speed; actual road-routing times may vary.';

    if (input.orderStatus === OrderStatus.DELIVERED) {
      return {
        distanceKm: 0,
        etaMinutes: 0,
        estimatedArrivalAt: now.toISOString(),
        leg: 'DELIVERED',
        approximationNote,
      };
    }

    const restaurantToCustomerKm = haversineDistanceKm(
      input.restaurantLat,
      input.restaurantLng,
      input.deliveryLat,
      input.deliveryLng
    );

    if (
      input.orderStatus === OrderStatus.PICKED_UP &&
      input.riderLat !== null &&
      input.riderLng !== null
    ) {
      const distanceKm = Number(
        haversineDistanceKm(
          input.riderLat,
          input.riderLng,
          input.deliveryLat,
          input.deliveryLng
        ).toFixed(2)
      );
      const travelMinutes = Math.max(1, Math.ceil((distanceKm / speedKmh) * 60));
      const eta = new Date(now.getTime() + travelMinutes * 60 * 1000);
      return {
        distanceKm,
        etaMinutes: travelMinutes,
        estimatedArrivalAt: eta.toISOString(),
        leg: 'TO_CUSTOMER',
        approximationNote,
      };
    }

    if (input.riderLat !== null && input.riderLng !== null) {
      const riderToRestaurantKm = haversineDistanceKm(
        input.riderLat,
        input.riderLng,
        input.restaurantLat,
        input.restaurantLng
      );
      const totalKm = Number((riderToRestaurantKm + restaurantToCustomerKm).toFixed(2));
      const travelMinutes = Math.max(2, Math.ceil((totalKm / speedKmh) * 60));
      const prepBuffer =
        input.orderStatus === OrderStatus.PLACED || input.orderStatus === OrderStatus.ACCEPTED
          ? Math.max(2, Math.round((input.avgPrepMinutes ?? 10) / 2))
          : 0;
      const etaMinutes = travelMinutes + prepBuffer;
      const eta = new Date(now.getTime() + etaMinutes * 60 * 1000);
      return {
        distanceKm: totalKm,
        etaMinutes,
        estimatedArrivalAt: eta.toISOString(),
        leg: 'TO_RESTAURANT_AND_CUSTOMER',
        approximationNote,
      };
    }

    const fallbackTravelMinutes = Math.max(3, Math.ceil((restaurantToCustomerKm / speedKmh) * 60));
    const prepMinutes = input.avgPrepMinutes ?? 12;
    const etaMinutes = fallbackTravelMinutes + prepMinutes;
    const eta = new Date(now.getTime() + etaMinutes * 60 * 1000);

    return {
      distanceKm: Number(restaurantToCustomerKm.toFixed(2)),
      etaMinutes,
      estimatedArrivalAt: eta.toISOString(),
      leg: 'PREPARING',
      approximationNote,
    };
  }
}

export const etaService: EtaProvider = new HaversineEtaService();
