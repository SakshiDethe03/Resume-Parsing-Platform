import type { PlatformEvent, TopicName } from '@resume-platform/contracts';

export interface PublishedMessageContext {
  messageId: string;
  attempt: number;
  attributes: Record<string, string>;
  publishTime: Date;
}

export type MessageHandler<TEvent extends PlatformEvent = PlatformEvent> = (
  event: TEvent,
  context: PublishedMessageContext,
) => Promise<void>;

export interface SubscribeOptions {
  subscriptionName: string;
  topicName: TopicName;
  dlqTopicName?: string;
  maxMessages?: number;
  maxDeliveryAttempts?: number;
}

export interface SubscriptionHandle {
  stop: () => Promise<void>;
}

export interface QueueClient {
  publish: (topic: TopicName | string, event: PlatformEvent, attributes?: Record<string, string>) => Promise<string>;
  publishBatch: (
    topic: TopicName | string,
    events: PlatformEvent[],
    attributes?: Record<string, string>,
  ) => Promise<string[]>;
  subscribe: <TEvent extends PlatformEvent = PlatformEvent>(
    options: SubscribeOptions,
    handler: MessageHandler<TEvent>,
  ) => Promise<SubscriptionHandle>;
  ping: () => Promise<boolean>;
  close: () => Promise<void>;
}
