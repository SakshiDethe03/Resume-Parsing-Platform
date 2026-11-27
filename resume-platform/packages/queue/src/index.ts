import type { Logger } from '@resume-platform/config';
import { GooglePubSubQueueClient } from './pubsub.js';
import { InMemoryQueueClient } from './memory.js';
import type { QueueClient } from './types.js';

export * from './types.js';
export * from './pubsub.js';
export * from './memory.js';

export interface CreateQueueClientOptions {
  mode?: 'pubsub' | 'memory';
  projectId?: string;
  pubsubEmulatorHost?: string;
  logger: Logger;
  batchMaxMessages?: number;
  batchMaxWaitMs?: number;
}

export function createQueueClient(options: CreateQueueClientOptions): QueueClient {
  if (options.mode === 'memory') {
    return new InMemoryQueueClient();
  }

  return new GooglePubSubQueueClient({
    projectId: options.projectId ?? 'resume-platform-local',
    apiEndpoint: options.pubsubEmulatorHost,
    logger: options.logger,
    batchMaxMessages: options.batchMaxMessages,
    batchMaxWaitMs: options.batchMaxWaitMs,
  });
}
