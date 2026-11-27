#!/usr/bin/env node
/**
 * Idempotently bootstraps local emulators (fake-gcs bucket + Pub/Sub topics & subscriptions).
 * Run after `pnpm infra:up`.
 */

const projectId = process.env.GCP_PROJECT_ID ?? 'resume-platform-local';
const pubsubHost = process.env.PUBSUB_EMULATOR_HOST ?? 'localhost:8085';
const gcsHost = process.env.GCS_EMULATOR_HOST ?? 'http://localhost:4443';
const bucketName = process.env.GCS_BUCKET_RAW_RESUMES ?? 'raw-resumes';

const TOPICS = [
  'resume.uploaded',
  'resume.text_extracted',
  'resume.parsed',
  'resume.delivered',
  'resume.failed',
  'resume.status_changed',
];

const SUBSCRIPTIONS = [
  { name: 'parse-service.resume-uploaded', topic: 'resume.uploaded', dlq: 'resume.uploaded.dlq' },
  { name: 'ai-extract-service.resume-text-extracted', topic: 'resume.text_extracted', dlq: 'resume.text_extracted.dlq' },
  { name: 'delivery-service.resume-parsed', topic: 'resume.parsed', dlq: 'resume.parsed.dlq' },
  { name: 'status-service.resume-uploaded', topic: 'resume.uploaded' },
  { name: 'status-service.resume-text-extracted', topic: 'resume.text_extracted' },
  { name: 'status-service.resume-parsed', topic: 'resume.parsed' },
  { name: 'status-service.resume-delivered', topic: 'resume.delivered' },
  { name: 'status-service.resume-failed', topic: 'resume.failed' },
];

async function ensureGcsBucket() {
  const res = await fetch(`${gcsHost}/storage/v1/b?project=${encodeURIComponent(projectId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: bucketName }),
  });

  if (res.ok) {
    console.log(`[gcs] created bucket: ${bucketName}`);
    return;
  }
  if (res.status === 409) {
    console.log(`[gcs] bucket already exists: ${bucketName}`);
    return;
  }
  throw new Error(`[gcs] failed to create bucket (${res.status}): ${await res.text()}`);
}

async function ensureTopic(topicName) {
  const url = `http://${pubsubHost}/v1/projects/${projectId}/topics/${topicName}`;
  const res = await fetch(url, { method: 'PUT' });
  if (res.ok) {
    console.log(`[pubsub] created topic: ${topicName}`);
    return;
  }
  if (res.status === 409) {
    console.log(`[pubsub] topic already exists: ${topicName}`);
    return;
  }
  throw new Error(`[pubsub] failed to create topic ${topicName} (${res.status}): ${await res.text()}`);
}

async function ensureSubscription(sub) {
  const url = `http://${pubsubHost}/v1/projects/${projectId}/subscriptions/${sub.name}`;
  const body = {
    topic: `projects/${projectId}/topics/${sub.topic}`,
    ackDeadlineSeconds: 60,
    ...(sub.dlq
      ? {
          deadLetterPolicy: {
            deadLetterTopic: `projects/${projectId}/topics/${sub.dlq}`,
            maxDeliveryAttempts: 5,
          },
        }
      : {}),
  };

  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.ok) {
    console.log(`[pubsub] created subscription: ${sub.name}`);
    return;
  }
  if (res.status === 409) {
    console.log(`[pubsub] subscription already exists: ${sub.name}`);
    return;
  }
  throw new Error(`[pubsub] failed to create subscription ${sub.name} (${res.status}): ${await res.text()}`);
}

async function main() {
  await ensureGcsBucket();
  for (const topic of TOPICS) {
    await ensureTopic(topic);
    await ensureTopic(`${topic}.dlq`);
  }
  for (const sub of SUBSCRIPTIONS) {
    await ensureSubscription(sub);
  }
  console.log('[bootstrap] local emulators ready.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
