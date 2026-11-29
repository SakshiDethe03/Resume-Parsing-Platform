import { randomUUID } from 'node:crypto';
import { PlatformEventSchema, dlqTopic, type PlatformEvent, type TopicName } from '@resume-platform/contracts';
import type { MessageHandler, QueueClient, SubscribeOptions, SubscriptionHandle } from './types.js';

interface StoredSubscription {
  options: SubscribeOptions;
  handler: MessageHandler<PlatformEvent>;
  active: boolean;
}

/**
 * Deterministic in-memory QueueClient for unit/integration tests without a Pub/Sub emulator.
 */
export class InMemoryQueueClient implements QueueClient {
  private readonly subscriptionsByTopic = new Map<string, Set<StoredSubscription>>();
  public readonly published = new Map<string, PlatformEvent[]>();
  private readonly asyncDelivery: boolean;

  constructor(options: { asyncDelivery?: boolean } = {}) {
    this.asyncDelivery = options.asyncDelivery ?? false;
  }

  async publish(
    topic: TopicName | string,
    event: PlatformEvent,
    attributes: Record<string, string> = {},
  ): Promise<string> {
    const validated = PlatformEventSchema.parse(event);
    const list = this.published.get(topic) ?? [];
    list.push(validated);
    this.published.set(topic, list);

    const subs = this.subscriptionsByTopic.get(topic);
    const messageId = randomUUID();
    if (subs && subs.size > 0) {
      const activeSubs = Array.from(subs).filter((sub) => sub.active);
      if (this.asyncDelivery) {
        setImmediate(() => {
          void Promise.all(
            activeSubs.map((sub) => this.deliverWithRetry(sub, validated, messageId, attributes)),
          );
        });
      } else {
        await Promise.all(
          activeSubs.map((sub) => this.deliverWithRetry(sub, validated, messageId, attributes)),
        );
      }
    }

    return messageId;
  }

  async publishBatch(
    topic: TopicName | string,
    events: PlatformEvent[],
    attributes: Record<string, string> = {},
  ): Promise<string[]> {
    return Promise.all(events.map((event) => this.publish(topic, event, attributes)));
  }

  private async deliverWithRetry(
    sub: StoredSubscription,
    event: PlatformEvent,
    messageId: string,
    attributes: Record<string, string>,
  ): Promise<void> {
    const maxAttempts = sub.options.maxDeliveryAttempts ?? 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await sub.handler(event, {
          messageId,
          attempt,
          attributes,
          publishTime: new Date(),
        });
        return;
      } catch {
        if (attempt === maxAttempts) {
          const deadLetter = sub.options.dlqTopicName ?? dlqTopic(sub.options.topicName);
          const dlqList = this.published.get(deadLetter) ?? [];
          dlqList.push(event);
          this.published.set(deadLetter, dlqList);
        }
      }
    }
  }

  async subscribe<TEvent extends PlatformEvent = PlatformEvent>(
    options: SubscribeOptions,
    handler: MessageHandler<TEvent>,
  ): Promise<SubscriptionHandle> {
    const entry: StoredSubscription = {
      options,
      handler: handler as MessageHandler<PlatformEvent>,
      active: true,
    };
    const set = this.subscriptionsByTopic.get(options.topicName) ?? new Set<StoredSubscription>();
    set.add(entry);
    this.subscriptionsByTopic.set(options.topicName, set);

    return {
      stop: async () => {
        entry.active = false;
        set.delete(entry);
      },
    };
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    this.subscriptionsByTopic.clear();
  }
}
