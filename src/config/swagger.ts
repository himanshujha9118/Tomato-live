export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live – Order Dispatch & Live Tracking API',
    version: '1.0.0',
    description: `Production backend for food delivery order orchestration, HMAC-verified payments, Redis GEO rider location tracking, BullMQ asynchronous dispatch with 30s offer expiration, atomic concurrency-safe assignment, Socket.IO/SSE live tracking, and AI customer support.

### Order State Machine
- **Legal Transitions:** \`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED\` (plus \`CANCELLED\` from \`PLACED\`, \`ACCEPTED\`, or \`READY\`).
- **Payment Gate:** Orders must have \`paymentStatus = SUCCEEDED\` before \`ACCEPTED\` or \`READY\`.
- **Async Dispatch:** Transitioning \`ACCEPTED -> READY\` enqueues a BullMQ job (never dispatched synchronously inside HTTP handlers).

### Rider Offer Lifecycle
- \`PENDING -> ACCEPTED | EXPIRED | REJECTED\`
- Offers expire after \`OFFER_TIMEOUT_SECONDS\` (default 30s). Late acceptance past \`expiresAt\` is rejected with \`409 OFFER_EXPIRED\`.

### Webhook Signature Verification
- Header: \`X-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256>\`
- Signature: \`HMAC-SHA256(WEBHOOK_SECRET, "<t>.<raw_body>")\` compared with timing-safe equality and replay timestamp tolerance.

### Socket.IO Live Tracking Contract
- Connect with \`auth: { token: "<jwt>" }\` or \`Authorization: Bearer <jwt>\`.
- Client events: \`order:subscribe\` (\`{ orderId }\`), \`order:unsubscribe\` (\`{ orderId }\`).
- Server events: \`order:status\`, \`rider:location\`, \`order:eta\`, \`order:delivered\`, \`rider:offer\`.`,
  },
  servers: [{ url: 'http://localhost:5000', description: 'Local Development' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: false },
          error: {
            type: 'object',
            properties: {
              code: {
                type: 'string',
                example: 'ILLEGAL_ORDER_TRANSITION',
                description:
                  'Error codes: VALIDATION_ERROR, MISSING_TOKEN, INVALID_TOKEN, INVALID_CREDENTIALS, INSUFFICIENT_ROLE, NOT_FOUND, IDEMPOTENCY_PAYLOAD_MISMATCH, PAYMENT_REQUIRED, ILLEGAL_ORDER_TRANSITION, OFFER_EXPIRED, RIDER_CAPACITY_EXCEEDED, RIDER_OFFLINE, INVALID_WEBHOOK_SIGNATURE, WEBHOOK_TIMESTAMP_EXPIRED, RATE_LIMIT_EXCEEDED',
              },
              message: { type: 'string' },
              details: { type: 'array', items: { type: 'object' } },
            },
          },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['System'],
        summary: 'Health check for PostgreSQL and Redis',
        responses: {
          '200': { description: 'All dependencies healthy' },
          '503': { description: 'One or more dependencies unavailable' },
        },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a CUSTOMER, RESTAURANT, RIDER, or ADMIN account',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 6 },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'] },
                  restaurant: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                      address: { type: 'string' },
                      latitude: { type: 'number' },
                      longitude: { type: 'number' },
                    },
                  },
                  rider: {
                    type: 'object',
                    properties: { capacity: { type: 'integer', default: 2 } },
                  },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'User registered with JWT token' },
          '409': { description: 'Email already exists' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Authenticate and receive a JWT access token',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Authenticated with JWT token' },
          '401': { description: 'Invalid credentials' },
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        security: [{ bearerAuth: [] }],
        summary: 'Get authenticated user profile',
        responses: { '200': { description: 'User profile' }, '401': { description: 'Unauthorized' } },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        summary: 'Create a new order idempotently',
        parameters: [
          {
            in: 'header',
            name: 'Idempotency-Key',
            required: true,
            schema: { type: 'string' },
            description: 'Unique key per order request for safe retries',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurantId'],
                properties: {
                  restaurantId: { type: 'string' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        quantity: { type: 'integer' },
                        unitPrice: { type: 'number' },
                      },
                    },
                  },
                  total: { type: 'number', example: 250 },
                  deliveryAddress: { type: 'string' },
                  deliveryLatitude: { type: 'number' },
                  deliveryLongitude: { type: 'number' },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Order created (or replayed from Idempotency-Key)' },
          '409': { description: 'Idempotency-Key reused with different payload' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        summary: 'Get order details (enforces ownership)',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Order details' },
          '403': { description: 'Forbidden' },
          '404': { description: 'Order not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        summary: 'Transition order state (triggers BullMQ dispatch on ACCEPTED -> READY)',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Order updated' },
          '409': { description: 'Illegal transition or unpaid order' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        security: [{ bearerAuth: [] }],
        summary: 'Get live tracking snapshot (JSON) or stream live updates (SSE via Accept: text/event-stream)',
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'query', name: 'stream', schema: { type: 'string', enum: ['sse'] } },
        ],
        responses: {
          '200': { description: 'Tracking snapshot or SSE stream' },
          '403': { description: 'Ownership check failed' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
        summary: 'Ingest rider GPS ping (5s cadence) into Redis GEO and broadcast ETA',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  latitude: { type: 'number', example: 25.3176 },
                  longitude: { type: 'number', example: 82.9739 },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Location updated' }, '403': { description: 'Forbidden' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
        summary: 'List active pending dispatch offers for a rider',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Pending offers list',
            content: {
              'application/json': {
                example: { offers: [{ offer_id: 'offer-id', order_id: 'order-id' }] },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
        summary: 'Atomically accept a dispatch offer and reserve rider capacity',
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and order assigned' },
          '409': { description: 'Expired offer, capacity exceeded, or order already assigned' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
        summary: 'Reject a pending dispatch offer and trigger re-dispatch',
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'Offer rejected' }, '409': { description: 'Not pending' } },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Signed HMAC-SHA256 payment webhook (idempotent by event id)',
        parameters: [
          {
            in: 'header',
            name: 'X-Signature',
            required: true,
            schema: { type: 'string', example: 't=1700000000,v1=<hmac_sha256_hex>' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string' },
                      amount: { type: 'number', example: 250 },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Webhook verified and processed (or safely deduplicated)' },
          '401': { description: 'Invalid or stale webhook signature' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['AI Support'],
        security: [{ bearerAuth: [] }],
        summary: 'Ask AI support about an order using real database tools and delay classification',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['question'],
                properties: {
                  orderId: { type: 'string' },
                  question: { type: 'string', example: 'Why is my order late?' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Grounded support response and tool data' } },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Evaluation'],
        summary: 'Provision test riders, restaurants, and customers (requires ENABLE_EVAL_ACTORS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  riders: { type: 'integer', example: 10 },
                  restaurants: { type: 'integer', example: 2 },
                  customers: { type: 'integer', example: 5 },
                  near: {
                    type: 'object',
                    properties: {
                      lat: { type: 'number', example: 25.3176 },
                      lng: { type: 'number', example: 82.9739 },
                    },
                  },
                  rider_capacity: { type: 'integer', example: 2 },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'Actors provisioned with JWT tokens' } },
      },
    },
    '/api/admin/metrics': {
      get: {
        tags: ['Admin'],
        security: [{ bearerAuth: [] }],
        summary: 'Operational metrics, dispatch latency, and surge ratio (ADMIN only)',
        responses: { '200': { description: 'Operational dashboard metrics' } },
      },
    },
    '/api/admin/delays': {
      get: {
        tags: ['Admin'],
        security: [{ bearerAuth: [] }],
        summary: 'Recent persisted delivery delay classifications (ADMIN only)',
        responses: { '200': { description: 'Delay classifications' } },
      },
    },
  },
};
