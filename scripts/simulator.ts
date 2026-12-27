import crypto from 'crypto';
import dotenv from 'dotenv';

dotenv.config();

interface SimulatorOptions {
  baseUrl: string;
  riders: number;
  orders: number;
  restaurants: number;
  customers: number;
  capacity: number;
  durationSec: number;
  pingIntervalMs: number;
  webhookSecret: string;
}

function parseArgs(): SimulatorOptions {
  const args = process.argv.slice(2);
  const getArg = (name: string, fallback: string) => {
    const prefix = `--${name}=`;
    const match = args.find((a) => a.startsWith(prefix));
    return match ? match.slice(prefix.length) : fallback;
  };

  const heavy = args.includes('--heavy');

  return {
    baseUrl: getArg('base-url', process.env.SIM_BASE_URL || 'http://localhost:5000'),
    riders: Number(getArg('riders', heavy ? '100' : '100')),
    orders: Number(getArg('orders', heavy ? '300' : '200')),
    restaurants: Number(getArg('restaurants', '10')),
    customers: Number(getArg('customers', '50')),
    capacity: Number(getArg('capacity', '2')),
    durationSec: Number(getArg('duration-sec', heavy ? '120' : '90')),
    pingIntervalMs: Number(getArg('ping-ms', '5000')),
    webhookSecret: process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  };
}

function signWebhook(secret: string, bodyObj: unknown) {
  const ts = Math.floor(Date.now() / 1000);
  const raw = JSON.stringify(bodyObj);
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');
  return { raw, signature: `t=${ts},v1=${sig}` };
}

async function apiRequest<T>(
  baseUrl: string,
  path: string,
  options: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: string | unknown;
  } = {}
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.headers ?? {}),
  };

  const bodyStr =
    typeof options.body === 'string'
      ? options.body
      : options.body !== undefined
        ? JSON.stringify(options.body)
        : undefined;

  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: bodyStr,
  });

  const text = await res.text();
  let data = {} as T;
  try {
    data = JSON.parse(text) as T;
  } catch {
    data = text as unknown as T;
  }

  return { status: res.status, data };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runSimulation() {
  const opts = parseArgs();
  console.log('Starting Tomato Live Dispatch Load Simulator with options:', {
    ...opts,
    webhookSecret: '[REDACTED]',
  });

  const centerLat = 25.3176;
  const centerLng = 82.9739;

  // 1. Provision actors via /api/eval/actors
  const actorsRes = await apiRequest<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }>(opts.baseUrl, '/api/eval/actors', {
    method: 'POST',
    body: {
      riders: opts.riders,
      restaurants: opts.restaurants,
      customers: opts.customers,
      near: { lat: centerLat, lng: centerLng },
      rider_capacity: opts.capacity,
    },
  });

  if (actorsRes.status !== 201) {
    throw new Error(`Failed to provision eval actors: HTTP ${actorsRes.status}`);
  }

  const { riders, restaurants, customers } = actorsRes.data;
  console.log(
    `Provisioned ${riders.length} riders (capacity=${opts.capacity}), ${restaurants.length} restaurants, ${customers.length} customers.`
  );

  // Track rider positions & metrics locally
  const riderCoords = new Map<string, { lat: number; lng: number }>();
  for (const r of riders) {
    riderCoords.set(r.id, {
      lat: centerLat + (Math.random() - 0.5) * 0.02,
      lng: centerLng + (Math.random() - 0.5) * 0.02,
    });
  }

  const orderStates = new Map<
    string,
    {
      restaurantToken: string;
      readyAtMs: number;
      assignedRiderId?: string;
      assignedRiderToken?: string;
      assignedAtMs?: number;
      delivered?: boolean;
    }
  >();

  let running = true;
  let duplicateAssignments = 0;
  let capacityViolations = 0;
  let expiredOrRejectedCount = 0;
  const riderActiveCount = new Map<string, number>();

  // 2. Start 5-second rider GPS ping loop + offer acceptance loop
  const riderLoop = (async () => {
    while (running) {
      await Promise.all(
        riders.map(async (r) => {
          const pos = riderCoords.get(r.id)!;
          pos.lat += (Math.random() - 0.5) * 0.0008;
          pos.lng += (Math.random() - 0.5) * 0.0008;

          await apiRequest(opts.baseUrl, `/api/riders/${r.id}/location`, {
            method: 'POST',
            token: r.token,
            body: { latitude: pos.lat, longitude: pos.lng },
          });

          const offersRes = await apiRequest<{
            offers: Array<{ offer_id: string; order_id: string }>;
          }>(opts.baseUrl, `/api/riders/${r.id}/offers`, {
            token: r.token,
          });

          if (offersRes.status === 200 && Array.isArray(offersRes.data.offers)) {
            for (const offer of offersRes.data.offers) {
              const acceptRes = await apiRequest<{
                order_id?: string;
                rider_id?: string;
                error?: { code?: string };
              }>(opts.baseUrl, `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
                method: 'POST',
                token: r.token,
              });

              if (acceptRes.status === 200) {
                const tracked = orderStates.get(offer.order_id);
                if (tracked) {
                  if (tracked.assignedRiderId && tracked.assignedRiderId !== r.id) {
                    duplicateAssignments += 1;
                  }
                  tracked.assignedRiderId = r.id;
                  tracked.assignedRiderToken = r.token;
                  tracked.assignedAtMs = Date.now();
                }

                const nextCount = (riderActiveCount.get(r.id) ?? 0) + 1;
                riderActiveCount.set(r.id, nextCount);
                if (nextCount > r.capacity) {
                  capacityViolations += 1;
                }

                // Transition PICKED_UP -> DELIVERED shortly after acceptance to free capacity in longer simulations
                setTimeout(async () => {
                  const pickRes = await apiRequest(opts.baseUrl, `/api/orders/${offer.order_id}/status`, {
                    method: 'POST',
                    token: r.token,
                    body: { status: 'PICKED_UP' },
                  });
                  if (pickRes.status === 200) {
                    await sleep(1500);
                    const delivRes = await apiRequest(
                      opts.baseUrl,
                      `/api/orders/${offer.order_id}/status`,
                      {
                        method: 'POST',
                        token: r.token,
                        body: { status: 'DELIVERED' },
                      }
                    );
                    if (delivRes.status === 200) {
                      riderActiveCount.set(r.id, Math.max(0, (riderActiveCount.get(r.id) ?? 1) - 1));
                      if (tracked) tracked.delivered = true;
                    }
                  }
                }, 1000);
              } else if (acceptRes.status === 409) {
                expiredOrRejectedCount += 1;
              }
            }
          }
        })
      );

      await sleep(opts.pingIntervalMs);
    }
  })();

  // 3. Generate orders spread across simulation window (or fast burst)
  const orderSpacingMs = Math.max(
    10,
    Math.floor(((opts.durationSec * 0.5) * 1000) / Math.max(1, opts.orders))
  );

  for (let i = 0; i < opts.orders; i += 1) {
    const cust = customers[i % customers.length];
    const rest = restaurants[i % restaurants.length];
    const idemKey = `sim-${Date.now()}-${i}-${crypto.randomBytes(3).toString('hex')}`;

    const createRes = await apiRequest<{ id: string; total: number }>(opts.baseUrl, '/api/orders', {
      method: 'POST',
      token: cust.token,
      headers: { 'Idempotency-Key': idemKey },
      body: {
        restaurantId: rest.id,
        items: [{ name: 'Combo Meal', quantity: 1, unitPrice: 250 }],
        deliveryLatitude: centerLat + (Math.random() - 0.5) * 0.02,
        deliveryLongitude: centerLng + (Math.random() - 0.5) * 0.02,
      },
    });

    if (createRes.status === 201 && createRes.data.id) {
      const orderId = createRes.data.id;
      const webhookPayload = {
        id: `sim_evt_${orderId}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: createRes.data.total },
      };
      const { raw, signature } = signWebhook(opts.webhookSecret, webhookPayload);

      await apiRequest(opts.baseUrl, '/api/payments/webhook', {
        method: 'POST',
        headers: { 'X-Signature': signature },
        body: raw,
      });

      await apiRequest(opts.baseUrl, `/api/orders/${orderId}/status`, {
        method: 'POST',
        token: rest.token,
        body: { status: 'ACCEPTED' },
      });

      const readyAtMs = Date.now();
      await apiRequest(opts.baseUrl, `/api/orders/${orderId}/status`, {
        method: 'POST',
        token: rest.token,
        body: { status: 'READY' },
      });

      orderStates.set(orderId, { restaurantToken: rest.token, readyAtMs });
    }

    if (orderSpacingMs > 0 && i % 5 === 0) {
      await sleep(orderSpacingMs * 5);
    }
  }

  // 4. Allow remaining dispatch & delivery cycles to settle
  const remainingWaitMs = Math.max(10_000, Math.min(30_000, opts.durationSec * 400));
  await sleep(remainingWaitMs);
  running = false;
  await riderLoop;

  // 5. Compute summary report
  const latenciesMs: number[] = [];
  let assignedOrders = 0;
  let unassignedOrders = 0;
  let deliveredOrders = 0;

  for (const state of orderStates.values()) {
    if (state.assignedRiderId && state.assignedAtMs) {
      assignedOrders += 1;
      latenciesMs.push(Math.max(0, state.assignedAtMs - state.readyAtMs));
    } else {
      unassignedOrders += 1;
    }
    if (state.delivered) deliveredOrders += 1;
  }

  latenciesMs.sort((a, b) => a - b);
  const avgLatencyMs =
    latenciesMs.length > 0
      ? Math.round(latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length)
      : 0;
  const p95LatencyMs =
    latenciesMs.length > 0 ? latenciesMs[Math.floor(latenciesMs.length * 0.95)] : 0;

  console.log('\n=== TOMATO LIVE SIMULATOR REPORT ===');
  console.log(
    JSON.stringify(
      {
        totalOrdersCreated: orderStates.size,
        successfulAssignments: assignedOrders,
        deliveredOrders,
        unassignedOrders,
        expiredOrRejectedAttempts: expiredOrRejectedCount,
        duplicateAssignments,
        capacityViolations,
        dispatchLatencyMs: {
          avg: avgLatencyMs,
          p95: p95LatencyMs,
          max: latenciesMs[latenciesMs.length - 1] ?? 0,
        },
      },
      null,
      2
    )
  );

  if (duplicateAssignments > 0 || capacityViolations > 0) {
    process.exitCode = 1;
  }
}

runSimulation().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
