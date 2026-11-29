import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

const GATEWAY_URL = __ENV.GATEWAY_URL || 'http://localhost:4000';
const API_KEY = __ENV.API_KEY || 'dev-local-api-key';
const TOTAL_RESUMES = Number(__ENV.TOTAL_RESUMES || 5000);
const CHUNK_SIZE = Math.min(500, Math.max(1, Number(__ENV.CHUNK_SIZE || 500)));
const UPLOAD_BYTES = (__ENV.UPLOAD_BYTES || 'true').toLowerCase() === 'true';
const VUS = Math.max(1, Math.ceil(TOTAL_RESUMES / CHUNK_SIZE));

const signedUrlLatency = new Trend('signed_url_latency_ms', true);
const gcsPutLatency = new Trend('gcs_put_latency_ms', true);
const completeLatency = new Trend('complete_latency_ms', true);
const acceptedResumes = new Counter('resumes_accepted_total');
const uploadedObjects = new Counter('resumes_put_ok_total');
const rateLimited = new Counter('rate_limited_429_total');
const errorRate = new Rate('burst_error_rate');

// Minimal valid PDF bytes with parseable text for unpdf/mock LLM.
const SAMPLE_PDF_BYTES = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>
endobj
4 0 obj
<< /Length 124 >>
stream
BT
/F1 11 Tf
50 740 Td
(Load Test Candidate - Backend Engineer - candidate@example.com - TypeScript Node.js PostgreSQL) Tj
ET
endstream
endobj
5 0 obj
<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>
endobj
xref
0 6
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000241 00000 n 
0000000415 00000 n 
trailer
<< /Size 6 /Root 1 0 R >>
startxref
483
%%EOF
`;

export const options = {
  scenarios: {
    ingest_burst: {
      executor: 'per-vu-iterations',
      vus: VUS,
      iterations: 1,
      maxDuration: __ENV.MAX_DURATION || '30s',
    },
  },
  thresholds: {
    burst_error_rate: ['rate<0.01'],
    signed_url_latency_ms: ['p(99)<1000'],
  },
};

export function setup() {
  const res = http.post(
    `${GATEWAY_URL}/api/v1/batches`,
    JSON.stringify({
      sector: 'Technology',
      roleTitle: 'Backend Engineer',
      templateId: 'loadtest-tpl',
      delivery: 'email',
      settings: { language: 'en', durationMinutes: 30 },
    }),
    {
      headers: {
        'content-type': 'application/json',
        'x-api-key': API_KEY,
      },
    },
  );

  check(res, {
    'batch created (201)': (r) => r.status === 201,
  });

  if (res.status !== 201) {
    throw new Error(`Failed to create batch in setup: ${res.status} ${res.body}`);
  }

  const batch = res.json();
  return { batchId: batch.id };
}

export default function (data) {
  const vuIndex = __VU - 1;
  const startIdx = vuIndex * CHUNK_SIZE;
  const count = Math.min(CHUNK_SIZE, TOTAL_RESUMES - startIdx);
  if (count <= 0) return;

  const files = [];
  for (let i = 0; i < count; i += 1) {
    const seq = startIdx + i;
    files.push({
      clientFileId: `vu-${__VU}-file-${seq}`,
      fileName: `candidate-${seq}.pdf`,
      mimeType: 'application/pdf',
      sizeBytes: SAMPLE_PDF_BYTES.length,
    });
  }

  const urlRes = http.post(
    `${GATEWAY_URL}/api/v1/batches/${data.batchId}/uploads`,
    JSON.stringify({ files }),
    {
      headers: {
        'content-type': 'application/json',
        'x-api-key': API_KEY,
      },
    },
  );

  signedUrlLatency.add(urlRes.timings.duration);
  if (urlRes.status === 429) {
    rateLimited.add(1);
    errorRate.add(1);
    const retryAfter = Number(urlRes.headers['Retry-After'] || 1);
    sleep(retryAfter);
    return;
  }

  const urlsOk = check(urlRes, {
    'signed urls issued (201)': (r) => r.status === 201,
  });
  errorRate.add(!urlsOk);
  if (!urlsOk) return;

  const items = urlRes.json().items || [];
  acceptedResumes.add(items.length);

  if (!UPLOAD_BYTES) return;

  const completed = [];
  const putBatchSize = 25;
  for (let offset = 0; offset < items.length; offset += putBatchSize) {
    const slice = items.slice(offset, offset + putBatchSize);
    const requests = slice.map((item) => ({
      method: 'PUT',
      url: item.uploadUrl,
      body: SAMPLE_PDF_BYTES,
      params: { headers: { 'content-type': 'application/pdf' } },
    }));

    const responses = http.batch(requests);
    for (let j = 0; j < responses.length; j += 1) {
      const putRes = responses[j];
      gcsPutLatency.add(putRes.timings.duration);
      const ok = putRes.status >= 200 && putRes.status < 300;
      errorRate.add(!ok);
      if (ok) {
        uploadedObjects.add(1);
        completed.push({ resumeId: slice[j].resumeId });
      }
    }
  }

  if (completed.length > 0) {
    const completeRes = http.post(
      `${GATEWAY_URL}/api/v1/batches/${data.batchId}/uploads/complete`,
      JSON.stringify({ items: completed }),
      {
        headers: {
          'content-type': 'application/json',
          'x-api-key': API_KEY,
        },
      },
    );
    completeLatency.add(completeRes.timings.duration);
    const completeOk = check(completeRes, {
      'uploads completed (200)': (r) => r.status === 200,
    });
    errorRate.add(!completeOk);
  }
}
