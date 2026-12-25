import {
  GoogleGenAI,
  Type,
  type Content,
  type FunctionDeclaration,
  type Part,
} from '@google/genai';
import { env } from '../../config/env.js';
import { query } from '../../db/pool.js';
import type { AuthUser } from '../../middleware/auth.js';
import { AppError } from '../../middleware/errorHandler.js';
import type { OrderStatus, PaymentStatus } from '../orders/orders.schemas.js';
import type { OrderEta } from '../tracking/eta.js';
import { classifyOrderDelay, type DelayClassification } from './delayClassifier.js';
import {
  getDispatchAttemptsTool,
  getLiveRiderEtaTool,
  getOrderStatusTool,
  getOrderTimelineTool,
  type DispatchAttemptsToolResult,
  type LiveRiderEtaToolResult,
  type OrderStatusToolResult,
} from './support.tools.js';

const MAX_TOOL_ROUNDS = 4;
const GEMINI_TIMEOUT_MS = 12_000;

const ALL_TOOL_NAMES = [
  'get_order_status',
  'get_order_timeline',
  'get_live_rider_eta',
  'get_dispatch_attempts',
] as const;
type SupportToolName = (typeof ALL_TOOL_NAMES)[number];

const SYSTEM_INSTRUCTION = `You are the Tomato Live order support assistant.
Strict rules:
1. ALWAYS call the provided backend tools before answering. Never invent, guess, or assume any order status, payment status, rider location, dispatch attempt, or ETA.
2. Explicitly state the exact order status returned by get_order_status.
3. Explain delays strictly using the real timestamps, rider online status, ETA, and dispatch offer counts returned by the tools.
4. Keep answers concise, clear, factual, and directly responsive to the user's question.`;

const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'get_order_status',
    description:
      'Fetch the exact current order status, payment status, assigned rider_id, total, coordinates, and timestamps from PostgreSQL.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'UUID of the order to inspect.' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order_timeline',
    description:
      'Fetch chronological order_events plus elapsed_total_minutes and elapsed_in_current_status_minutes.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'UUID of the order to inspect.' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_live_rider_eta',
    description:
      'Fetch rider online heartbeat status, live rider location (Redis with Postgres fallback), and dynamic Haversine ETA.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'UUID of the order to inspect.' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_dispatch_attempts',
    description:
      'Fetch rider offer dispatch counts (total, pending, expired, declined, accepted) and latest offer status.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'UUID of the order to inspect.' },
      },
      required: ['order_id'],
    },
  },
];

interface OrderOwnershipRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
}

export type SupportAnswerMode = 'gemini_tools' | 'deterministic_fallback';

export interface AskSupportResponse {
  answer: string;
  order_id: string;
  order_status: OrderStatus;
  payment_status: PaymentStatus;
  rider_id: string | null;
  eta: OrderEta | null;
  delay_classification: DelayClassification;
  tools_called: string[];
  grounded: true;
  mode: SupportAnswerMode;
}

function canAccessOrder(order: OrderOwnershipRow, user: AuthUser): boolean {
  if (user.role === 'admin') return true;
  if (user.role === 'customer') {
    return order.customer_id === user.actorId || order.customer_id === user.id;
  }
  if (user.role === 'restaurant') return order.restaurant_id === user.actorId;
  if (user.role === 'rider') return order.rider_id !== null && order.rider_id === user.actorId;
  return false;
}

function isSupportToolName(name: string): name is SupportToolName {
  return (ALL_TOOL_NAMES as readonly string[]).includes(name);
}

function buildDeterministicAnswer(params: {
  orderStatus: OrderStatusToolResult;
  riderEta: LiveRiderEtaToolResult | null;
  dispatchAttempts: DispatchAttemptsToolResult;
  delayClassification: DelayClassification;
}): string {
  const { orderStatus, riderEta, dispatchAttempts, delayClassification } = params;
  const parts: string[] = [
    `Order ${orderStatus.id} is currently in status ${orderStatus.status} (payment: ${orderStatus.payment_status}).`,
  ];

  if (orderStatus.status === 'DELIVERED') {
    parts.push(
      orderStatus.delivered_at
        ? `It was delivered at ${orderStatus.delivered_at}.`
        : 'It has been delivered.',
    );
  } else if (orderStatus.status === 'CANCELLED') {
    parts.push('This order has been cancelled.');
  } else {
    if (orderStatus.rider_id) {
      const onlineLabel =
        riderEta?.rider_online === false
          ? 'currently offline (>60s since last heartbeat)'
          : riderEta?.rider_online === true
            ? 'online'
            : 'status unknown';
      parts.push(`Rider ${orderStatus.rider_id} is assigned (${onlineLabel}).`);
    } else if (dispatchAttempts.total_offers > 0) {
      parts.push(
        `No rider is assigned yet (${dispatchAttempts.total_offers} offer(s) sent, ${dispatchAttempts.expired_offers} expired, ${dispatchAttempts.pending_offers} pending).`,
      );
    } else {
      parts.push('No rider is assigned yet.');
    }

    if (riderEta?.eta) {
      parts.push(
        `Estimated arrival: ${riderEta.eta.eta_minutes} min (${riderEta.eta.distance_km} km remaining).`,
      );
    }
  }

  parts.push(`Status assessment (${delayClassification.delay_category}): ${delayClassification.summary}`);
  return parts.join(' ');
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Gemini request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function askSupport(
  orderId: string,
  question: string,
  user: AuthUser,
): Promise<AskSupportResponse> {
  const ownershipResult = await query<OrderOwnershipRow>(
    `SELECT id, customer_id, restaurant_id, rider_id
     FROM orders
     WHERE id = $1`,
    [orderId],
  );

  const ownership = ownershipResult.rows[0];
  if (!ownership) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  if (!canAccessOrder(ownership, user)) {
    throw new AppError(403, 'FORBIDDEN', 'You are not authorized to query support for this order');
  }

  const nowMs = Date.now();
  // Memoize real tool executions per request so top-level structured fields and
  // Gemini tool responses are always 100% consistent without duplicate DB/Redis queries.
  const [orderStatus, timeline, riderEta, dispatchAttempts] = await Promise.all([
    getOrderStatusTool(orderId),
    getOrderTimelineTool(orderId, nowMs),
    getLiveRiderEtaTool(orderId, nowMs),
    getDispatchAttemptsTool(orderId),
  ]);

  if (!orderStatus) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  const delayClassification = classifyOrderDelay({
    order: orderStatus,
    timeline,
    dispatchAttempts,
    riderOnline: riderEta?.rider_online ?? null,
    eta: riderEta?.eta ?? null,
    nowMs,
  });

  const toolResults: Record<SupportToolName, unknown> = {
    get_order_status: orderStatus,
    get_order_timeline: timeline,
    get_live_rider_eta: riderEta,
    get_dispatch_attempts: dispatchAttempts,
  };

  let mode: SupportAnswerMode = 'deterministic_fallback';
  let answer = '';
  const toolsCalled: string[] = [];

  if (env.GEMINI_API_KEY) {
    try {
      const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
      const contents: Content[] = [
        {
          role: 'user',
          parts: [{ text: `Order ID: ${orderId}\nQuestion: ${question}` }],
        },
      ];

      let geminiText = '';

      for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        const response = await withTimeout(
          ai.models.generateContent({
            model: env.GEMINI_MODEL,
            contents,
            config: {
              systemInstruction: SYSTEM_INSTRUCTION,
              temperature: 0,
              tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
            },
          }),
          GEMINI_TIMEOUT_MS,
        );

        const functionCalls = response.functionCalls;
        if (functionCalls && functionCalls.length > 0) {
          const modelContent: Content = response.candidates?.[0]?.content ?? {
            role: 'model',
            parts: functionCalls.map((fc) => ({ functionCall: fc })),
          };
          contents.push(modelContent);

          const responseParts: Part[] = [];
          for (const call of functionCalls) {
            const name = call.name ?? '';
            if (!isSupportToolName(name)) {
              responseParts.push({
                functionResponse: {
                  name,
                  response: { error: `Unknown tool: ${name}` },
                },
              });
              continue;
            }

            // Security guard: always use the already-authorized request orderId,
            // ignoring any order_id argument the model may have supplied.
            if (!toolsCalled.includes(name)) {
              toolsCalled.push(name);
            }

            responseParts.push({
              functionResponse: {
                name,
                response: { result: toolResults[name] },
              },
            });
          }

          contents.push({
            role: 'user',
            parts: responseParts,
          });
          continue;
        }

        geminiText = response.text?.trim() ?? '';
        break;
      }

      if (geminiText && toolsCalled.includes('get_order_status')) {
        answer = geminiText;
        mode = 'gemini_tools';
      } else {
        console.warn(
          `[support] Falling back to deterministic response for order ${orderId} (hasText=${Boolean(geminiText)}, calledGetOrderStatus=${toolsCalled.includes('get_order_status')})`,
        );
      }
    } catch (err) {
      console.error(`[support] Gemini tool loop failed for order ${orderId}:`, err);
    }
  }

  if (mode === 'deterministic_fallback') {
    answer = buildDeterministicAnswer({
      orderStatus,
      riderEta,
      dispatchAttempts,
      delayClassification,
    });
    for (const toolName of ALL_TOOL_NAMES) {
      if (!toolsCalled.includes(toolName)) {
        toolsCalled.push(toolName);
      }
    }
  }

  return {
    answer,
    order_id: orderStatus.id,
    order_status: orderStatus.status,
    payment_status: orderStatus.payment_status,
    rider_id: orderStatus.rider_id,
    eta: riderEta?.eta ?? null,
    delay_classification: delayClassification,
    tools_called: toolsCalled,
    grounded: true,
    mode,
  };
}
