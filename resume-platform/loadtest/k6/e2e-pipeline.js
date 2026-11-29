import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend } from 'k6/metrics';

const GATEWAY_URL = __ENV.GATEWAY_URL || 'http://localhost:4000';
const MOCK_EVALORA_URL = __ENV.MOCK_EVALORA_URL || '';
const API_KEY = __ENV.API_KEY || 'dev-local-api-key';
const TOTAL_RESUMES = Number(__ENV.TOTAL_RESUMES || 200);
const CHUNK_SIZE = Math.min(500, Number(__ENV.CHUNK_SIZE || 100));
const POLL_TIMEOUT_SEC = Number(__ENV.POLL_TIMEOUT_SEC || 180);

const drainDurationTrend = new Trend('e2e_drain_duration_ms', true);

function makeUniquePdf(seq) {
  const line = `Candidate ${seq} - Backend Engineer - candidate.${seq}@example.com - 4 years TypeScript Node.js PostgreSQL`;
  return `%PDF-1.4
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
<< /Length ${line.length + 34} >>
stream
BT
/F1 11 Tf
50 740 Td
(${line}) Tj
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
0000000430 00000 n 
trailer
<< /Size 6 /Root 1 0 R >>
startxref
498
%%EOF
`;
}

export const options = {
  vus: 1,
  iterations: 1,
};

export default function () {
  const startMs = Date.now();
  const headers = {
    'content-type': 'application/json',
    'x-api-key': API_KEY,
  };

  if (MOCK_EVALORA_URL) {
    http.post(`${MOCK_EVALORA_URL}/_mock/reset`);
  }

  const batchRes = http.post(
    `${GATEWAY_URL}/api/v1/batches`,
    JSON.stringify({
      sector: 'Technology',
      roleTitle: 'Backend Engineer',
      templateId: 'e2e-tpl',
      delivery: 'email',
      settings: { language: 'en', durationMinutes: 30 },
    }),
    { headers },
  );
  check(batchRes, { 'batch created': (r) => r.status === 201 });
  const batchId = batchRes.json().id;

  for (let offset = 0; offset < TOTAL_RESUMES; offset += CHUNK_SIZE) {
    const count = Math.min(CHUNK_SIZE, TOTAL_RESUMES - offset);
    const files = [];
    const payloads = [];
    for (let i = 0; i < count; i += 1) {
      const seq = offset + i;
      const bytes = makeUniquePdf(seq);
      payloads.push(bytes);
      files.push({
        clientFileId: `e2e-${seq}`,
        fileName: `candidate-${seq}.pdf`,
        mimeType: 'application/pdf',
        sizeBytes: bytes.length,
      });
    }

    const urlRes = http.post(
      `${GATEWAY_URL}/api/v1/batches/${batchId}/uploads`,
      JSON.stringify({ files }),
      { headers },
    );
    check(urlRes, { 'signed urls issued': (r) => r.status === 201 });
    const items = urlRes.json().items;

    const putReqs = items.map((item, idx) => ({
      method: 'PUT',
      url: item.uploadUrl,
      body: payloads[idx],
      params: { headers: { 'content-type': 'application/pdf' } },
    }));
    const putResponses = http.batch(putReqs);
    const completed = [];
    for (let i = 0; i < putResponses.length; i += 1) {
      if (putResponses[i].status >= 200 && putResponses[i].status < 300) {
        completed.push({ resumeId: items[i].resumeId });
      }
    }

    const completeRes = http.post(
      `${GATEWAY_URL}/api/v1/batches/${batchId}/uploads/complete`,
      JSON.stringify({ items: completed }),
      { headers },
    );
    check(completeRes, { 'chunk completed': (r) => r.status === 200 });
  }

  const deadline = Date.now() + POLL_TIMEOUT_SEC * 1000;
  let finalSummary = null;

  while (Date.now() < deadline) {
    const sumRes = http.get(`${GATEWAY_URL}/api/v1/batches/${batchId}/summary`, { headers });
    if (sumRes.status === 200) {
      const summary = sumRes.json();
      const counts = summary.counts || {};
      const terminal =
        (counts.DELIVERED || 0) +
        (counts.NEEDS_REVIEW || 0) +
        (counts.FAILED_UPLOAD || 0) +
        (counts.FAILED_PARSE || 0) +
        (counts.FAILED_EXTRACT || 0) +
        (counts.FAILED_DELIVERY || 0);

      if (summary.totalFiles >= TOTAL_RESUMES && terminal >= TOTAL_RESUMES) {
        finalSummary = summary;
        break;
      }
    }
    sleep(1);
  }

  drainDurationTrend.add(Date.now() - startMs);

  check(finalSummary, {
    'batch finished draining before timeout': (s) => s !== null,
    'zero lost resumes': (s) => s && s.totalFiles === TOTAL_RESUMES,
    'all resumes delivered': (s) => s && (s.counts?.DELIVERED || 0) === TOTAL_RESUMES,
  });

  if (MOCK_EVALORA_URL && finalSummary) {
    const mockRes = http.get(`${MOCK_EVALORA_URL}/_mock/deliveries`);
    check(mockRes, {
      'mock Evalora received all externalRefs': (r) =>
        r.status === 200 && r.json().count === TOTAL_RESUMES,
    });
  }
}
