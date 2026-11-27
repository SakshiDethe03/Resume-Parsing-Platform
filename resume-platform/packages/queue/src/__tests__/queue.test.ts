import { describe, expect, it } from 'vitest';
import { TOPICS, buildEventEnvelope, dlqTopic } from '@resume-platform/contracts';
import { InMemoryQueueClient } from '../index.js';

describe('@resume-platform/queue', () => {
  it('publishes and delivers validated events to subscribers', async () => {
    const queue = new InMemoryQueueClient();
    const received: string[] = [];

    const sub = await queue.subscribe(
      {
        subscriptionName: 'test-sub',
        topicName: TOPICS.RESUME_UPLOADED,
      },
      async (event) => {
        if (event.eventType === TOPICS.RESUME_UPLOADED) {
          received.push(event.payload.resumeId);
        }
      },
    );

    const event = buildEventEnvelope(TOPICS.RESUME_UPLOADED, {
      resumeId: '11111111-1111-4111-8111-111111111111',
      batchId: '22222222-2222-4222-8222-222222222222',
      clientId: '33333333-3333-4333-8333-333333333333',
      fileKey: 'raw-resumes/b/r.pdf',
      fileName: 'r.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1024,
    });

    await queue.publish(TOPICS.RESUME_UPLOADED, event);
    await sub.stop();

    expect(received).toEqual(['11111111-1111-4111-8111-111111111111']);
  });

  it('forwards poison messages to the DLQ after maxDeliveryAttempts', async () => {
    const queue = new InMemoryQueueClient();

    await queue.subscribe(
      {
        subscriptionName: 'failing-sub',
        topicName: TOPICS.RESUME_UPLOADED,
        maxDeliveryAttempts: 2,
      },
      async () => {
        throw new Error('poison message');
      },
    );

    const event = buildEventEnvelope(TOPICS.RESUME_UPLOADED, {
      resumeId: '11111111-1111-4111-8111-111111111111',
      batchId: '22222222-2222-4222-8222-222222222222',
      clientId: '33333333-3333-4333-8333-333333333333',
      fileKey: 'raw-resumes/b/r.pdf',
      fileName: 'r.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1024,
    });

    await queue.publish(TOPICS.RESUME_UPLOADED, event);

    const dlqMessages = queue.published.get(dlqTopic(TOPICS.RESUME_UPLOADED)) ?? [];
    expect(dlqMessages).toHaveLength(1);
    expect(dlqMessages[0]?.eventId).toBe(event.eventId);
  });
});
