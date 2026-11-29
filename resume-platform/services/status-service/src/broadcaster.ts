import { EventEmitter } from 'node:events';
import type { Logger } from '@resume-platform/config';
import type { Redis } from 'ioredis';

export interface BatchProgressMessage {
  batchId: string;
  eventType: string;
  resumeId: string;
  occurredAt: string;
  counts?: Record<string, number>;
  totalFiles?: number;
}

export type BatchProgressListener = (message: BatchProgressMessage) => void;

export interface BatchEventBroadcaster {
  publish: (message: BatchProgressMessage) => Promise<void>;
  subscribe: (batchId: string, listener: BatchProgressListener) => () => void;
  close: () => Promise<void>;
}

export class InMemoryBatchEventBroadcaster implements BatchEventBroadcaster {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  async publish(message: BatchProgressMessage): Promise<void> {
    this.emitter.emit(message.batchId, message);
  }

  subscribe(batchId: string, listener: BatchProgressListener): () => void {
    this.emitter.on(batchId, listener);
    return () => {
      this.emitter.off(batchId, listener);
    };
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}

export class RedisBatchEventBroadcaster implements BatchEventBroadcaster {
  private readonly localEmitter = new EventEmitter();
  private readonly channelPrefix = 'batch-events:';

  constructor(
    private readonly publisher: Redis,
    private readonly subscriber: Redis,
    private readonly logger: Logger,
  ) {
    this.localEmitter.setMaxListeners(0);
    this.subscriber.on('message', (channel, payload) => {
      if (!channel.startsWith(this.channelPrefix)) return;
      const batchId = channel.slice(this.channelPrefix.length);
      try {
        const parsed = JSON.parse(payload) as BatchProgressMessage;
        this.localEmitter.emit(batchId, parsed);
      } catch (err) {
        this.logger.warn({ err, channel }, 'failed parsing redis SSE broadcast message');
      }
    });
  }

  async publish(message: BatchProgressMessage): Promise<void> {
    const channel = `${this.channelPrefix}${message.batchId}`;
    await this.publisher.publish(channel, JSON.stringify(message));
  }

  subscribe(batchId: string, listener: BatchProgressListener): () => void {
    const channel = `${this.channelPrefix}${batchId}`;
    if (this.localEmitter.listenerCount(batchId) === 0) {
      void this.subscriber.subscribe(channel).catch((err) => {
        this.logger.error({ err, channel }, 'failed subscribing to redis SSE channel');
      });
    }
    this.localEmitter.on(batchId, listener);

    return () => {
      this.localEmitter.off(batchId, listener);
      if (this.localEmitter.listenerCount(batchId) === 0) {
        void this.subscriber.unsubscribe(channel).catch(() => {});
      }
    };
  }

  async close(): Promise<void> {
    this.localEmitter.removeAllListeners();
    await this.subscriber.quit().catch(() => {});
    await this.publisher.quit().catch(() => {});
  }
}
