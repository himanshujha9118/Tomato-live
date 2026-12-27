import { Role } from '@prisma/client';
import { z } from 'zod';
import { ForbiddenError, NotFoundError } from '../../common/errors/AppError';
import { AuthUserPayload } from '../../common/middleware/auth';
import { prisma } from '../../config/database';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { supportToolsService } from './support.tools';

export const askSupportSchema = z.object({
  orderId: z.string().min(1).optional(),
  question: z.string().min(1).max(1000),
});

export type AskSupportInput = z.infer<typeof askSupportSchema>;

export interface LlmSupportProvider {
  answerQuestion(orderId: string, question: string): Promise<{
    answer: string;
    provider: 'openai' | 'deterministic-fallback';
    toolsUsed: string[];
    data: Record<string, unknown>;
  }>;
}

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'getOrderStatus',
      description: 'Get the real database status, payment status, and timestamps of an order',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getRiderLocation',
      description: 'Get the latest real GPS coordinates of the rider assigned to an order',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getEstimatedDelivery',
      description: 'Get the estimated delivery time and remaining distance in km for an order',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getRestaurantStatus',
      description: 'Get restaurant name, open/closed status, and average preparation minutes',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'classifyDelayReason',
      description: 'Classify and record why an order is delayed using live operational signals',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
] as const;

async function executeTool(name: string, orderId: string): Promise<unknown> {
  switch (name) {
    case 'getOrderStatus':
      return supportToolsService.getOrderStatus(orderId);
    case 'getRiderLocation':
      return supportToolsService.getRiderLocation(orderId);
    case 'getEstimatedDelivery':
      return supportToolsService.getEstimatedDelivery(orderId);
    case 'getRestaurantStatus':
      return supportToolsService.getRestaurantStatus(orderId);
    case 'classifyDelayReason':
      return supportToolsService.classifyDelayReason(orderId);
    default:
      return { available: false, message: `Unknown tool: ${name}` };
  }
}

export class DeterministicSupportProvider implements LlmSupportProvider {
  async answerQuestion(orderId: string, question: string) {
    const q = question.toLowerCase();
    const toolsUsed: string[] = ['getOrderStatus', 'getEstimatedDelivery'];
    const data: Record<string, unknown> = {};

    const statusInfo = await supportToolsService.getOrderStatus(orderId);
    const etaInfo = await supportToolsService.getEstimatedDelivery(orderId);
    data.orderStatus = statusInfo;
    data.estimatedDelivery = etaInfo;

    const asksDelay =
      q.includes('late') || q.includes('delay') || q.includes('why') || q.includes('slow');
    const asksLocation =
      q.includes('where') || q.includes('location') || q.includes('track') || q.includes('rider');

    let riderInfo: Awaited<ReturnType<typeof supportToolsService.getRiderLocation>> | null = null;
    let delayInfo: Awaited<ReturnType<typeof supportToolsService.classifyDelayReason>> | null = null;
    let restaurantInfo: Awaited<ReturnType<typeof supportToolsService.getRestaurantStatus>> | null =
      null;

    if (asksLocation || !asksDelay) {
      toolsUsed.push('getRiderLocation');
      riderInfo = await supportToolsService.getRiderLocation(orderId);
      data.riderLocation = riderInfo;
    }

    if (asksDelay) {
      toolsUsed.push('getRestaurantStatus', 'classifyDelayReason');
      restaurantInfo = await supportToolsService.getRestaurantStatus(orderId);
      delayInfo = await supportToolsService.classifyDelayReason(orderId);
      data.restaurantStatus = restaurantInfo;
      data.delayClassification = delayInfo;
    }

    const parts: string[] = [];
    if ('status' in statusInfo) {
      parts.push(
        `Order ${orderId} is currently ${statusInfo.status} (payment: ${statusInfo.paymentStatus}).`
      );
    }

    if (riderInfo) {
      if (riderInfo.available) {
        parts.push(
          `Your rider's latest location is (${riderInfo.latitude}, ${riderInfo.longitude}) updated at ${riderInfo.updatedAt}.`
        );
      } else {
        parts.push(riderInfo.message ?? 'Rider location is currently unavailable.');
      }
    }

    if (etaInfo && 'available' in etaInfo && etaInfo.available && 'etaMinutes' in etaInfo) {
      parts.push(
        `Estimated delivery is in ${etaInfo.etaMinutes} minute(s) (~${etaInfo.distanceKm} km remaining, arrival around ${etaInfo.estimatedArrivalAt}).`
      );
    } else if (etaInfo && 'message' in etaInfo && etaInfo.message) {
      parts.push(String(etaInfo.message));
    }

    if (delayInfo && 'available' in delayInfo && delayInfo.available && 'category' in delayInfo) {
      parts.push(`Delay analysis (${delayInfo.category}): ${delayInfo.reason}`);
    }

    return {
      answer: parts.join(' '),
      provider: 'deterministic-fallback' as const,
      toolsUsed,
      data,
    };
  }
}

export class OpenAiSupportProvider implements LlmSupportProvider {
  private readonly fallback = new DeterministicSupportProvider();

  async answerQuestion(orderId: string, question: string) {
    if (!env.AI_API_KEY) {
      return this.fallback.answerQuestion(orderId, question);
    }

    try {
      const toolsUsed: string[] = [];
      const data: Record<string, unknown> = {};
      const messages: Array<Record<string, unknown>> = [
        {
          role: 'system',
          content:
            'You are Tomato Live customer support. Always call the provided tools to inspect real database state for the given orderId. Never invent order status, rider coordinates, delivery times, or payment information. If a tool reports unavailable data, clearly state that it is unavailable. Never attempt to modify order or payment state.',
        },
        {
          role: 'user',
          content: `Order ID: ${orderId}\nCustomer question: ${question}`,
        },
      ];

      for (let step = 0; step < 4; step += 1) {
        const resp = await fetch(`${env.AI_BASE_URL}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.AI_API_KEY}`,
          },
          body: JSON.stringify({
            model: env.AI_MODEL || 'gpt-4o-mini',
            messages,
            tools: TOOL_DEFINITIONS,
            tool_choice: 'auto',
            temperature: 0.2,
          }),
        });

        if (!resp.ok) {
          throw new Error(`AI provider returned HTTP ${resp.status}`);
        }

        const json = (await resp.json()) as {
          choices?: Array<{
            message?: {
              content?: string | null;
              tool_calls?: Array<{
                id: string;
                function: { name: string; arguments: string };
              }>;
            };
          }>;
        };

        const msg = json.choices?.[0]?.message;
        if (!msg) break;

        if (msg.tool_calls && msg.tool_calls.length > 0) {
          messages.push({
            role: 'assistant',
            content: msg.content ?? null,
            tool_calls: msg.tool_calls,
          });

          for (const call of msg.tool_calls) {
            const toolName = call.function.name;
            let parsedOrderId = orderId;
            try {
              const args = JSON.parse(call.function.arguments || '{}') as { orderId?: string };
              if (args.orderId) parsedOrderId = orderId; // Enforce authenticated customer's orderId
            } catch {
              // keep verified orderId
            }

            const result = await executeTool(toolName, parsedOrderId);
            toolsUsed.push(toolName);
            data[toolName] = result;
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify(result),
            });
          }
          continue;
        }

        if (msg.content) {
          return {
            answer: msg.content,
            provider: 'openai' as const,
            toolsUsed,
            data,
          };
        }
      }

      return this.fallback.answerQuestion(orderId, question);
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'AI provider failed; using deterministic fallback');
      return this.fallback.answerQuestion(orderId, question);
    }
  }
}

export class AiSupportService {
  constructor(private readonly provider: LlmSupportProvider = new OpenAiSupportProvider()) {}

  async ask(actor: AuthUserPayload, input: AskSupportInput) {
    let targetOrderId = input.orderId;

    if (!targetOrderId) {
      const latestOrder = await prisma.order.findFirst({
        where: { customerId: actor.userId },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      if (!latestOrder) {
        throw new NotFoundError('No order found for customer', 'ORDER_NOT_FOUND');
      }
      targetOrderId = latestOrder.id;
    } else {
      const order = await prisma.order.findUnique({
        where: { id: targetOrderId },
        select: { id: true, customerId: true },
      });
      if (!order) {
        throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
      }
      if (actor.role !== Role.ADMIN && order.customerId !== actor.userId) {
        throw new ForbiddenError('You can only ask support about your own orders', 'ORDER_ACCESS_DENIED');
      }
    }

    const result = await this.provider.answerQuestion(targetOrderId, input.question);
    return {
      orderId: targetOrderId,
      question: input.question,
      ...result,
    };
  }
}

export const aiSupportService = new AiSupportService();
