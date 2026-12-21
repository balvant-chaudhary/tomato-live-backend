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
