import { PubSub, type Message, type Subscription, type Topic } from '@google-cloud/pubsub';
import type { Logger } from '@resume-platform/config';
import { PlatformEventSchema, dlqTopic, type PlatformEvent, type TopicName } from '@resume-platform/contracts';
import type { MessageHandler, QueueClient, SubscribeOptions, SubscriptionHandle } from './types.js';

export interface GooglePubSubQueueOptions {
  projectId: string;
  logger: Logger;
  apiEndpoint?: string;
  batchMaxMessages?: number;
  batchMaxWaitMs?: number;
}

export class GooglePubSubQueueClient implements QueueClient {
  private readonly client: PubSub;
  private readonly logger: Logger;
  private readonly topics = new Map<string, Topic>();
  private readonly activeSubscriptions = new Set<Subscription>();
  private readonly batchMaxMessages: number;
  private readonly batchMaxWaitMs: number;

  constructor(options: GooglePubSubQueueOptions) {
    this.logger = options.logger;
    this.batchMaxMessages = options.batchMaxMessages ?? 100;
    this.batchMaxWaitMs = options.batchMaxWaitMs ?? 15;
    this.client = new PubSub({
      projectId: options.projectId,
      ...(options.apiEndpoint ? { apiEndpoint: options.apiEndpoint } : {}),
    });
  }

  private getTopic(topicName: string): Topic {
    let topic = this.topics.get(topicName);
    if (!topic) {
      topic = this.client.topic(topicName, {
        batching: {
          maxMessages: this.batchMaxMessages,
          maxMilliseconds: this.batchMaxWaitMs,
        },
      });
      this.topics.set(topicName, topic);
    }
    return topic;
  }

  async publish(
    topicName: TopicName | string,
    event: PlatformEvent,
    attributes: Record<string, string> = {},
  ): Promise<string> {
    const validated = PlatformEventSchema.parse(event);
    const topic = this.getTopic(topicName);
    const data = Buffer.from(JSON.stringify(validated), 'utf8');

    return topic.publishMessage({
      data,
      attributes: {
        eventId: validated.eventId,
        eventType: validated.eventType,
        correlationId: validated.correlationId,
        ...attributes,
      },
    });
  }

  async publishBatch(
    topicName: TopicName | string,
    events: PlatformEvent[],
    attributes: Record<string, string> = {},
  ): Promise<string[]> {
    if (events.length === 0) {
      return [];
    }
    return Promise.all(events.map((event) => this.publish(topicName, event, attributes)));
  }

  async subscribe<TEvent extends PlatformEvent = PlatformEvent>(
    options: SubscribeOptions,
    handler: MessageHandler<TEvent>,
  ): Promise<SubscriptionHandle> {
    const subscription = this.client.subscription(options.subscriptionName, {
      flowControl: {
        maxMessages: options.maxMessages ?? 25,
        allowExcessMessages: false,
      },
    });
    this.activeSubscriptions.add(subscription);

    let inFlight = 0;
    let stopping = false;
    let resolveDrain: (() => void) | undefined;

    const maxAttempts = options.maxDeliveryAttempts ?? 5;
    const deadLetterName = options.dlqTopicName ?? dlqTopic(options.topicName);

    const onMessage = (message: Message) => {
      if (stopping) {
        message.nack();
        return;
      }

      inFlight += 1;
      void (async () => {
        try {
          const raw = JSON.parse(message.data.toString('utf8')) as unknown;
          const event = PlatformEventSchema.parse(raw) as TEvent;
          const deliveryAttempt = message.deliveryAttempt ?? event.attempt ?? 1;

          await handler(event, {
            messageId: message.id,
            attempt: deliveryAttempt,
            attributes: message.attributes,
            publishTime: message.publishTime,
          });
          message.ack();
        } catch (err: unknown) {
          const deliveryAttempt = message.deliveryAttempt ?? 1;
          this.logger.error(
            {
              err,
              subscription: options.subscriptionName,
              messageId: message.id,
              deliveryAttempt,
            },
            'failed processing pubsub message',
          );

          if (deliveryAttempt >= maxAttempts) {
            await this.forwardToDlq(deadLetterName, message, err);
            message.ack();
          } else {
            message.nack();
          }
        } finally {
          inFlight -= 1;
          if (stopping && inFlight === 0 && resolveDrain) {
            resolveDrain();
          }
        }
      })();
    };

    const onError = (err: Error) => {
      this.logger.error({ err, subscription: options.subscriptionName }, 'pubsub subscription error');
    };

    subscription.on('message', onMessage);
    subscription.on('error', onError);

    return {
      stop: async () => {
        if (stopping) return;
        stopping = true;
        subscription.off('message', onMessage);
        subscription.off('error', onError);

        if (inFlight > 0) {
          await new Promise<void>((resolve) => {
            resolveDrain = resolve;
          });
        }
        await subscription.close();
        this.activeSubscriptions.delete(subscription);
      },
    };
  }

  private async forwardToDlq(dlqName: string, message: Message, err: unknown): Promise<void> {
    try {
      const dlq = this.getTopic(dlqName);
      await dlq.publishMessage({
        data: message.data,
        attributes: {
          ...message.attributes,
          originalMessageId: message.id,
          dlqReason: err instanceof Error ? err.message.slice(0, 500) : 'unknown_error',
          dlqAt: new Date().toISOString(),
        },
      });
      this.logger.warn({ dlqName, messageId: message.id }, 'message moved to DLQ');
    } catch (dlqErr: unknown) {
      this.logger.error({ err: dlqErr, dlqName, messageId: message.id }, 'failed forwarding message to DLQ');
    }
  }

  async ping(): Promise<boolean> {
    try {
      await this.client.getTopics({ pageSize: 1 });
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await Promise.all(Array.from(this.activeSubscriptions).map((sub) => sub.close()));
    this.activeSubscriptions.clear();
    await this.client.close();
  }
}
