import { parseEnv } from '../../src/config/env';
import { haversineDistanceKm, isValidLatitude, isValidLongitude } from '../../src/common/utils/geo';
import { computeHmacSha256Hex, hashRequestPayload, timingSafeHexCompare } from '../../src/common/utils/crypto';

describe('Phase 2 Foundation', () => {
  describe('parseEnv', () => {
    it('parses valid environment configuration with defaults', () => {
      const cfg = parseEnv({
        DATABASE_URL: 'postgresql://postgres:password@localhost:5432/tomato_live',
        REDIS_URL: 'redis://localhost:6379',
        JWT_SECRET: 'super_secret_key_123',
        WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      });
      expect(cfg.PORT).toBe(5000);
      expect(cfg.DISPATCH_RADIUS_KM).toBe(5);
      expect(cfg.OFFER_TIMEOUT_SECONDS).toBe(30);
      expect(cfg.RIDER_OFFLINE_SECONDS).toBe(60);
      expect(cfg.AVERAGE_RIDER_SPEED_KMH).toBe(25);
    });

    it('throws when required secrets are missing', () => {
      expect(() =>
        parseEnv({
          DATABASE_URL: '',
          REDIS_URL: 'redis://localhost:6379',
          JWT_SECRET: 'short',
          WEBHOOK_SECRET: 'whsec_test',
        })
      ).toThrow(/Invalid environment configuration/);
    });
  });

  describe('geo utilities', () => {
    it('computes Haversine distance accurately', () => {
      const dist = haversineDistanceKm(25.3176, 82.9739, 25.3276, 82.9839);
      expect(dist).toBeGreaterThan(1.3);
      expect(dist).toBeLessThan(1.6);
    });

    it('validates latitude and longitude ranges', () => {
      expect(isValidLatitude(25.3176)).toBe(true);
      expect(isValidLatitude(-91)).toBe(false);
      expect(isValidLongitude(82.9739)).toBe(true);
      expect(isValidLongitude(181)).toBe(false);
    });
  });

  describe('crypto utilities', () => {
    it('hashes equivalent payloads identically regardless of key order', () => {
      const a = hashRequestPayload({ b: 2, a: { y: 2, x: 1 } });
      const b = hashRequestPayload({ a: { x: 1, y: 2 }, b: 2 });
      expect(a).toBe(b);
    });

    it('verifies HMAC-SHA256 signatures with timing-safe comparison', () => {
      const sig = computeHmacSha256Hex('whsec_aiopen_r2_test', '1700000000.{"id":"evt_1"}');
      expect(timingSafeHexCompare(sig, sig)).toBe(true);
      expect(timingSafeHexCompare(sig, '0'.repeat(64))).toBe(false);
    });
  });
});
