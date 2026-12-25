export const openApiDocument = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '0.1.0',
    description: 'Food delivery order dispatch and live tracking backend API.',
  },
  servers: [
    {
      url: '/',
      description: 'Current host',
    },
  ],
  tags: [
    { name: 'System', description: 'Health and service diagnostics' },
    { name: 'Auth', description: 'Registration, login, and identity endpoints' },
    { name: 'Orders', description: 'Order lifecycle state machine and idempotent creation' },
    { name: 'Tracking', description: 'Real-time SSE order tracking and dynamic Haversine ETA' },
    { name: 'Riders', description: 'High-frequency rider location ingestion and online presence' },
    { name: 'Dispatch', description: 'Zone surge pricing, batching, and BullMQ dispatch queues' },
    { name: 'Payments', description: 'Signed payment webhooks with replay protection' },
    { name: 'Support', description: 'Grounded AI support with tool calling and ops delay classification' },
    { name: 'Eval', description: 'Automated evaluation hooks (guarded by ENABLE_EVAL_HOOKS)' },
  ],
  components: {
    securitySchemes: {
      BearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'JWT containing { sub, role, actorId } signed with HS256.',
      },
    },
    schemas: {
      UserRole: {
        type: 'string',
        enum: ['customer', 'restaurant', 'rider', 'admin'],
      },
      OrderStatus: {
        type: 'string',
        enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
      },
      PaymentStatus: {
        type: 'string',
        enum: ['PENDING', 'PAID', 'FAILED'],
      },
      OrderItemInput: {
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          name: { type: 'string' },
          quantity: { type: 'integer', minimum: 1 },
          qty: { type: 'integer', minimum: 1 },
          unit_price: { type: 'number', minimum: 0 },
          price: { type: 'number', minimum: 0 },
        },
      },
      CreateOrderRequest: {
        type: 'object',
        required: ['restaurant_id'],
        properties: {
          restaurant_id: { type: 'string', format: 'uuid' },
          items: {
            type: 'array',
            items: { $ref: '#/components/schemas/OrderItemInput' },
          },
          total: {
            type: 'number',
            exclusiveMinimum: 0,
            description: 'Optional when items include unit_price/price; computed deterministically if omitted.',
          },
          dropoff: {
            type: 'object',
            required: ['lat', 'lng'],
            properties: {
              lat: { type: 'number', minimum: -90, maximum: 90 },
              lng: { type: 'number', minimum: -180, maximum: 180 },
            },
          },
          dropoff_lat: { type: 'number', minimum: -90, maximum: 90 },
          dropoff_lng: { type: 'number', minimum: -180, maximum: 180 },
        },
      },
      OrderEvent: {
        type: 'object',
        required: ['id', 'order_id', 'from_status', 'to_status', 'actor_id', 'actor_role', 'metadata', 'created_at'],
        properties: {
          id: { type: 'integer' },
          order_id: { type: 'string', format: 'uuid' },
          from_status: { type: 'string', nullable: true },
          to_status: { type: 'string' },
          actor_id: { type: 'string', format: 'uuid', nullable: true },
          actor_role: { type: 'string', nullable: true },
          metadata: { type: 'object' },
          created_at: { type: 'string', format: 'date-time' },
        },
      },
      Order: {
        type: 'object',
        required: [
          'id',
          'customer_id',
          'restaurant_id',
          'rider_id',
          'status',
          'payment_status',
          'total',
          'items',
          'pickup_lat',
          'pickup_lng',
          'dropoff_lat',
          'dropoff_lng',
          'created_at',
          'updated_at',
          'ready_at',
          'accepted_at',
          'picked_up_at',
          'delivered_at',
        ],
        properties: {
          id: { type: 'string', format: 'uuid' },
          customer_id: { type: 'string', format: 'uuid' },
          restaurant_id: { type: 'string', format: 'uuid' },
          rider_id: { type: 'string', format: 'uuid', nullable: true },
          status: { $ref: '#/components/schemas/OrderStatus' },
          payment_status: { $ref: '#/components/schemas/PaymentStatus' },
          total: { type: 'number' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                item_id: { type: 'string' },
                name: { type: 'string' },
                quantity: { type: 'integer' },
                unit_price: { type: 'number' },
              },
            },
          },
          pickup_lat: { type: 'number' },
          pickup_lng: { type: 'number' },
          dropoff_lat: { type: 'number' },
          dropoff_lng: { type: 'number' },
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
          ready_at: { type: 'string', format: 'date-time', nullable: true },
          accepted_at: { type: 'string', format: 'date-time', nullable: true },
          picked_up_at: { type: 'string', format: 'date-time', nullable: true },
          delivered_at: { type: 'string', format: 'date-time', nullable: true },
        },
      },
      OrderDetail: {
        allOf: [
          { $ref: '#/components/schemas/Order' },
          {
            type: 'object',
            required: ['events'],
            properties: {
              events: {
                type: 'array',
                items: { $ref: '#/components/schemas/OrderEvent' },
              },
            },
          },
        ],
      },
      UpdateOrderStatusRequest: {
        type: 'object',
        required: ['status'],
        properties: {
          status: {
            type: 'string',
            enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
        },
      },
      TrackingEventPayload: {
        type: 'object',
        required: [
          'event',
          'order_id',
          'status',
          'payment_status',
          'rider_id',
          'rider_location',
          'pickup',
          'dropoff',
          'eta',
          'timestamp',
        ],
        properties: {
          event: {
            type: 'string',
            enum: ['snapshot', 'status_changed', 'rider_assigned', 'rider_location'],
          },
          order_id: { type: 'string', format: 'uuid' },
          status: { $ref: '#/components/schemas/OrderStatus' },
          payment_status: { $ref: '#/components/schemas/PaymentStatus' },
          rider_id: { type: 'string', format: 'uuid', nullable: true },
          rider_location: {
            type: 'object',
            nullable: true,
            properties: {
              lat: { type: 'number' },
              lng: { type: 'number' },
              ts: { type: 'integer' },
              heading: { type: 'number' },
              speed_kmh: { type: 'number' },
            },
          },
          pickup: {
            type: 'object',
            required: ['lat', 'lng'],
            properties: {
              lat: { type: 'number' },
              lng: { type: 'number' },
            },
          },
          dropoff: {
            type: 'object',
            required: ['lat', 'lng'],
            properties: {
              lat: { type: 'number' },
              lng: { type: 'number' },
            },
          },
          eta: {
            type: 'object',
            required: ['distance_km', 'eta_minutes', 'estimated_arrival_iso'],
            properties: {
              distance_km: { type: 'number' },
              eta_minutes: { type: 'integer' },
              estimated_arrival_iso: { type: 'string', format: 'date-time', nullable: true },
            },
          },
          metadata: { type: 'object' },
          timestamp: { type: 'string', format: 'date-time' },
        },
      },
      RiderLocationRequest: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 },
          heading: { type: 'number', minimum: 0, maximum: 360 },
          speed_kmh: { type: 'number', minimum: 0, maximum: 200 },
        },
      },
      RiderLocationResponse: {
        type: 'object',
        required: ['rider_id', 'lat', 'lng', 'online_ttl_seconds', 'timestamp'],
        properties: {
          rider_id: { type: 'string', format: 'uuid' },
          lat: { type: 'number' },
          lng: { type: 'number' },
          online_ttl_seconds: { type: 'integer', example: 60 },
          timestamp: { type: 'string', format: 'date-time' },
        },
      },
      RiderOffersResponse: {
        type: 'object',
        required: ['offers'],
        properties: {
          offers: {
            type: 'array',
            items: {
              type: 'object',
              required: ['offer_id', 'order_id', 'expires_at'],
              properties: {
                offer_id: { type: 'string', format: 'uuid' },
                order_id: { type: 'string', format: 'uuid' },
                expires_at: { type: 'string', format: 'date-time' },
              },
            },
          },
        },
      },
      AcceptRiderOfferResponse: {
        type: 'object',
        required: ['accepted', 'offer_id', 'order', 'rider'],
        properties: {
          accepted: { type: 'boolean', enum: [true] },
          offer_id: { type: 'string', format: 'uuid' },
          order: { $ref: '#/components/schemas/Order' },
          rider: {
            type: 'object',
            required: ['id', 'active_orders', 'capacity'],
            properties: {
              id: { type: 'string', format: 'uuid' },
              active_orders: { type: 'integer' },
              capacity: { type: 'integer' },
            },
          },
        },
      },
      ZoneSurgeResponse: {
        type: 'object',
        required: ['surge_multiplier', 'level', 'ready_orders', 'available_riders', 'radius_km'],
        properties: {
          surge_multiplier: { type: 'number', enum: [1.0, 1.25, 1.5, 2.0] },
          level: { type: 'string', enum: ['NORMAL', 'MODERATE', 'HIGH', 'CRITICAL'] },
          ready_orders: { type: 'integer' },
          available_riders: { type: 'integer' },
          radius_km: { type: 'number' },
        },
      },
      PaymentWebhookRequest: {
        type: 'object',
        required: ['id', 'type', 'data'],
        properties: {
          id: { type: 'string', minLength: 1, description: 'Unique webhook event identifier for idempotency.' },
          type: { type: 'string', example: 'payment.succeeded' },
          data: {
            type: 'object',
            required: ['order_id', 'amount'],
            properties: {
              order_id: { type: 'string', format: 'uuid' },
              amount: { type: 'number', exclusiveMinimum: 0 },
            },
          },
        },
      },
      PaymentWebhookResponse: {
        type: 'object',
        required: ['received', 'duplicate', 'event_id'],
        properties: {
          received: { type: 'boolean', enum: [true] },
          duplicate: { type: 'boolean' },
          event_id: { type: 'string' },
          order_id: { type: 'string', format: 'uuid' },
          payment_status: { $ref: '#/components/schemas/PaymentStatus' },
        },
      },
      SupportAskRequest: {
        type: 'object',
        required: ['order_id', 'question'],
        properties: {
          order_id: {
            type: 'string',
            format: 'uuid',
            description: 'Also accepts alias `orderId`.',
          },
          question: {
            type: 'string',
            minLength: 1,
            maxLength: 1000,
            description: 'Also accepts alias `message`.',
          },
        },
      },
      DelayClassification: {
        type: 'object',
        required: ['delay_category', 'severity', 'signals', 'summary'],
        properties: {
          delay_category: {
            type: 'string',
            enum: [
              'DELIVERED',
              'CANCELLED',
              'PAYMENT_PENDING',
              'RESTAURANT_ACCEPTANCE_DELAY',
              'RESTAURANT_PREP_DELAY',
              'DISPATCH_TIMEOUT_CASCADE',
              'NO_RIDER_AVAILABLE',
              'RIDER_OFFLINE',
              'PICKUP_WAIT_DELAY',
              'DELIVERY_TRANSIT_DELAY',
              'ON_TIME',
            ],
          },
          severity: {
            type: 'string',
            enum: ['none', 'low', 'medium', 'high'],
          },
          signals: {
            type: 'array',
            items: { type: 'string' },
          },
          summary: { type: 'string' },
        },
      },
      SupportAskResponse: {
        type: 'object',
        required: [
          'answer',
          'order_id',
          'order_status',
          'payment_status',
          'rider_id',
          'eta',
          'delay_classification',
          'tools_called',
          'grounded',
          'mode',
        ],
        properties: {
          answer: { type: 'string' },
          order_id: { type: 'string', format: 'uuid' },
          order_status: { $ref: '#/components/schemas/OrderStatus' },
          payment_status: { $ref: '#/components/schemas/PaymentStatus' },
          rider_id: { type: 'string', format: 'uuid', nullable: true },
          eta: {
            type: 'object',
            nullable: true,
            properties: {
              distance_km: { type: 'number' },
              eta_minutes: { type: 'integer' },
              estimated_arrival_iso: { type: 'string', format: 'date-time', nullable: true },
            },
          },
          delay_classification: { $ref: '#/components/schemas/DelayClassification' },
          tools_called: {
            type: 'array',
            items: { type: 'string' },
          },
          grounded: { type: 'boolean', enum: [true] },
          mode: {
            type: 'string',
            enum: ['gemini_tools', 'deterministic_fallback'],
          },
        },
      },
      ErrorResponse: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: {},
            },
          },
        },
      },
      RegisterRequest: {
        type: 'object',
        required: ['email', 'password', 'name', 'role'],
        properties: {
          email: { type: 'string', format: 'email' },
          password: { type: 'string', minLength: 6, maxLength: 128 },
          name: { type: 'string', minLength: 1, maxLength: 200 },
          role: { $ref: '#/components/schemas/UserRole' },
          lat: {
            type: 'number',
            minimum: -90,
            maximum: 90,
            description: 'Required for role=restaurant; optional initial latitude for role=rider (provide with lng).',
          },
          lng: {
            type: 'number',
            minimum: -180,
            maximum: 180,
            description: 'Required for role=restaurant; optional initial longitude for role=rider (provide with lat).',
          },
          capacity: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            default: 2,
            description: 'Concurrent order capacity for role=rider.',
          },
        },
      },
      LoginRequest: {
        type: 'object',
        required: ['email', 'password'],
        properties: {
          email: { type: 'string', format: 'email' },
          password: { type: 'string', minLength: 1, maxLength: 128 },
        },
      },
      AuthResponseUser: {
        type: 'object',
        required: ['id', 'email', 'name', 'role', 'actorId'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          email: { type: 'string', format: 'email' },
          name: { type: 'string' },
          role: { $ref: '#/components/schemas/UserRole' },
          actorId: {
            type: 'string',
            format: 'uuid',
            description: 'restaurants.id for restaurant, riders.id for rider, or users.id for customer/admin.',
          },
        },
      },
      AuthResponse: {
        type: 'object',
        required: ['token', 'user'],
        properties: {
          token: { type: 'string' },
          user: { $ref: '#/components/schemas/AuthResponseUser' },
        },
      },
      AuthenticatedUser: {
        type: 'object',
        required: ['id', 'role', 'actorId'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          role: { $ref: '#/components/schemas/UserRole' },
          actorId: { type: 'string', format: 'uuid' },
          email: { type: 'string', format: 'email' },
        },
      },
      EvalActorsRequest: {
        type: 'object',
        required: ['riders', 'restaurants', 'customers', 'near'],
        properties: {
          riders: { type: 'integer', minimum: 0, maximum: 500 },
          restaurants: { type: 'integer', minimum: 0, maximum: 500 },
          customers: { type: 'integer', minimum: 0, maximum: 500 },
          near: {
            type: 'object',
            required: ['lat', 'lng'],
            properties: {
              lat: { type: 'number', minimum: -90, maximum: 90 },
              lng: { type: 'number', minimum: -180, maximum: 180 },
            },
          },
          rider_capacity: { type: 'integer', minimum: 1, maximum: 100, default: 2 },
        },
      },
      EvalActorsResponse: {
        type: 'object',
        required: ['riders', 'restaurants', 'customers'],
        properties: {
          riders: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'token', 'capacity'],
              properties: {
                id: { type: 'string', format: 'uuid' },
                token: { type: 'string' },
                capacity: { type: 'integer' },
              },
            },
          },
          restaurants: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'token'],
              properties: {
                id: { type: 'string', format: 'uuid' },
                token: { type: 'string' },
              },
            },
          },
          customers: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'token'],
              properties: {
                id: { type: 'string', format: 'uuid' },
                token: { type: 'string' },
              },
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
        summary: 'Health check',
        description: 'Reports service status and connectivity to configured dependencies.',
        responses: {
          '200': {
            description: 'Service is healthy (dependencies are ok or unconfigured).',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    status: { type: 'string', enum: ['ok'] },
                    service: { type: 'string' },
                    timestamp: { type: 'string', format: 'date-time' },
                    uptimeSeconds: { type: 'number' },
                    checks: {
                      type: 'object',
                      properties: {
                        database: { type: 'string', enum: ['ok', 'unconfigured', 'error'] },
                        redis: { type: 'string', enum: ['ok', 'unconfigured', 'error'] },
                      },
                    },
                  },
                },
              },
            },
          },
          '503': {
            description: 'Service is degraded because a configured dependency failed.',
          },
        },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a new user and linked actor profile',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/RegisterRequest' },
            },
          },
        },
        responses: {
          '201': {
            description: 'User registered successfully.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AuthResponse' },
              },
            },
          },
          '400': {
            description: 'Validation error.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '409': {
            description: 'Email already registered.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '429': {
            description: 'Rate limit exceeded (RATE_LIMIT_EXCEEDED, 30 req / 60s per IP).',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Authenticate user and issue JWT',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/LoginRequest' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Authenticated successfully.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AuthResponse' },
              },
            },
          },
          '400': {
            description: 'Validation error.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '401': {
            description: 'Invalid credentials.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '429': {
            description: 'Rate limit exceeded (RATE_LIMIT_EXCEEDED, 30 req / 60s per IP).',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Return current authenticated user from JWT',
        security: [{ BearerAuth: [] }],
        responses: {
          '200': {
            description: 'Authenticated user claims.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AuthenticatedUser' },
              },
            },
          },
          '401': {
            description: 'Missing, invalid, or expired bearer token.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create a new order (idempotent when Idempotency-Key header is provided)',
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            in: 'header',
            name: 'Idempotency-Key',
            required: false,
            schema: { type: 'string', maxLength: 255 },
            description: 'Optional key for safely retrying order creation.',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CreateOrderRequest' },
            },
          },
        },
        responses: {
          '201': {
            description: 'Order created (or replayed from matching Idempotency-Key).',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Order' },
              },
            },
          },
          '400': {
            description: 'Validation error.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '401': {
            description: 'Missing or invalid token.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '403': {
            description: 'Only customer or admin may place orders.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '404': {
            description: 'Restaurant not found.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '409': {
            description: 'Idempotency-Key reused with a different payload or user (IDEMPOTENCY_CONFLICT).',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '429': {
            description: 'Rate limit exceeded (RATE_LIMIT_EXCEEDED, 120 req / 60s per user).',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Fetch an order with its ordered status event timeline',
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            in: 'path',
            name: 'id',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'Order details with events.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/OrderDetail' },
              },
            },
          },
          '400': {
            description: 'Invalid order UUID.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '401': {
            description: 'Missing or invalid token.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '403': {
            description: 'Caller does not own or serve this order.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '404': {
            description: 'Order not found.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition an order status using strict role-gated state machine rules',
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            in: 'path',
            name: 'id',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/UpdateOrderStatusRequest' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Order status updated.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Order' },
              },
            },
          },
          '400': {
            description: 'Validation error.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '401': {
            description: 'Missing or invalid token.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '403': {
            description: 'Caller role or ownership is not allowed for this transition.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '404': {
            description: 'Order not found.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '409': {
            description: 'Illegal transition, unpaid order (PAYMENT_REQUIRED), or unassigned rider (RIDER_NOT_ASSIGNED).',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        summary: 'Stream real-time order status, rider location, and dynamic ETA via SSE',
        description:
          'Accepts `Authorization: Bearer <jwt>` or `?token=<jwt>` (for native EventSource). Emits unnamed `data: <json>\\n\\n` frames with a 20-second `: ping` heartbeat.',
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            in: 'path',
            name: 'id',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            in: 'query',
            name: 'token',
            required: false,
            schema: { type: 'string' },
            description: 'Optional JWT alternative to the Authorization header for EventSource clients.',
          },
        ],
        responses: {
          '200': {
            description: 'Server-Sent Events stream emitting TrackingEventPayload JSON frames.',
            content: {
              'text/event-stream': {
                schema: { $ref: '#/components/schemas/TrackingEventPayload' },
              },
            },
          },
          '400': {
            description: 'Invalid order UUID.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '401': {
            description: 'Missing, invalid, or expired token.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '403': {
            description: 'Caller does not own or serve this order.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '404': {
            description: 'Order not found.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS ping, refresh 60s online heartbeat, and throttle DB checkpoints',
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            in: 'path',
            name: 'id',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/RiderLocationRequest' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Location recorded in Redis GEO and live hash.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RiderLocationResponse' },
              },
            },
          },
          '400': {
            description: 'Invalid rider UUID or coordinate bounds.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '401': {
            description: 'Missing or invalid token.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '403': {
            description: 'Only the owning rider or an admin may update location.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '404': {
            description: 'Rider not found (RIDER_NOT_FOUND).',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'List active non-expired pending dispatch offers for a rider',
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            in: 'path',
            name: 'id',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'Active pending dispatch offers.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RiderOffersResponse' },
              },
            },
          },
          '400': {
            description: 'Invalid rider UUID.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '401': {
            description: 'Missing or invalid token.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '403': {
            description: 'Only the owning rider or an admin may view offers.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Atomically accept a pending dispatch offer before its 30s expiration',
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            in: 'path',
            name: 'id',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            in: 'path',
            name: 'offerId',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'Offer accepted and order assigned atomically.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AcceptRiderOfferResponse' },
              },
            },
          },
          '400': {
            description: 'Invalid rider or offer UUID.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '401': {
            description: 'Missing or invalid token.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '403': {
            description: 'Only the owning rider or an admin may accept this offer.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '404': {
            description: 'Offer, order, or rider not found.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '409': {
            description:
              'OFFER_EXPIRED, OFFER_NOT_PENDING, ORDER_NOT_READY, ORDER_ALREADY_ASSIGNED, or RIDER_AT_CAPACITY.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    },
    '/api/dispatch/surge': {
      get: {
        tags: ['Dispatch'],
        summary: 'Calculate real-time zone surge multiplier within 10km of coordinates',
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            in: 'query',
            name: 'lat',
            required: true,
            schema: { type: 'number', minimum: -90, maximum: 90 },
          },
          {
            in: 'query',
            name: 'lng',
            required: true,
            schema: { type: 'number', minimum: -180, maximum: 180 },
          },
        ],
        responses: {
          '200': {
            description: 'Zone surge multiplier and supply/demand counts.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ZoneSurgeResponse' },
              },
            },
          },
          '400': {
            description: 'Invalid lat/lng query parameters.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '401': {
            description: 'Missing or invalid token.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Receive signed payment provider webhook events',
        description:
          'Verifies HMAC-SHA256 over `${t}.${rawBodyUtf8}` using `WEBHOOK_SECRET` against `X-Signature: t=<unix seconds>,v1=<hex>` with a 300-second replay window.',
        parameters: [
          {
            in: 'header',
            name: 'X-Signature',
            required: true,
            schema: {
              type: 'string',
              example: 't=1700000000,v1=0123456789abcdef...',
            },
            description: 'Format: t=<unix seconds>,v1=<64-char hex HMAC-SHA256 signature>.',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/PaymentWebhookRequest' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Webhook accepted (or duplicate event_id safely ignored).',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/PaymentWebhookResponse' },
              },
            },
          },
          '400': {
            description: 'Malformed JSON (INVALID_JSON) or payload validation error.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '401': {
            description: 'Missing/invalid signature (INVALID_WEBHOOK_SIGNATURE) or expired timestamp (WEBHOOK_TIMESTAMP_EXPIRED).',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '404': {
            description: 'Target order not found (transaction rolled back).',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        summary: 'Ask grounded AI support about an order status, ETA, or delay reason',
        description:
          'Uses @google/genai function calling over real Postgres/Redis read tools with strict orderId authorization enforcement and deterministic grounded fallback.',
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/SupportAskRequest' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Grounded support response with structured order state and delay classification.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/SupportAskResponse' },
              },
            },
          },
          '400': {
            description: 'Validation error.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '401': {
            description: 'Missing or invalid token.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '403': {
            description: 'Caller does not own or serve this order.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '404': {
            description: 'Order not found (ORDER_NOT_FOUND).',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '429': {
            description: 'Rate limit exceeded (RATE_LIMIT_EXCEEDED, 20 req / 60s per user).',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Eval'],
        summary: 'Bulk-seed riders, restaurants, and customers for automated evaluation',
        description:
          'Guarded by ENABLE_EVAL_HOOKS=true. Seeds rider coordinates into Redis when REDIS_URL is configured.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/EvalActorsRequest' },
            },
          },
        },
        responses: {
          '201': {
            description: 'Actors created and JWTs returned.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/EvalActorsResponse' },
              },
            },
          },
          '400': {
            description: 'Validation error.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          '403': {
            description: 'Evaluation hooks are disabled (EVAL_HOOKS_DISABLED).',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
        },
      },
    },
  },
} as const;
