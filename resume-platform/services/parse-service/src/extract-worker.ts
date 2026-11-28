import { extractTextFromBytes, type ExtractWorkerInput, type ExtractWorkerOutput } from './extractor.js';

export default async function runExtractWorker(
  input: ExtractWorkerInput,
): Promise<ExtractWorkerOutput> {
  return extractTextFromBytes(input);
}
