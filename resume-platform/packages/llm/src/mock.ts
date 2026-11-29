import type { ParsedResumePayload } from '@resume-platform/contracts';
import type { LlmCompletionRequest, LlmCompletionResponse, LlmProvider } from './types.js';

const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
const PHONE_REGEX = /(?:\+?\d[\d\s\-()]{7,18}\d)/;
const YEARS_REGEX = /(\d{1,2})\+?\s*(?:years?|yrs?)\s*(?:of\s*)?(?:experience)?/i;

const KNOWN_SKILLS = [
  'TypeScript',
  'JavaScript',
  'Node.js',
  'React',
  'PostgreSQL',
  'Postgres',
  'Redis',
  'GCP',
  'Docker',
  'Kubernetes',
  'Terraform',
  'Python',
  'Go',
  'AWS',
];

function extractResumeTextFromPrompt(messages: LlmCompletionRequest['messages']): string {
  const userMessage = messages.find((m) => m.role === 'user')?.content ?? '';
  const match = /<UNTRUSTED_RESUME_TEXT>\s*([\s\S]*?)\s*<\/UNTRUSTED_RESUME_TEXT>/.exec(
    userMessage,
  );
  return match?.[1]?.trim() ?? userMessage;
}

/**
 * Deterministic mock LLM provider for local dev and zero-cost k6 load tests.
 */
export class MockLlmProvider implements LlmProvider {
  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const rawText = extractResumeTextFromPrompt(req.messages);
    const firstLine = rawText.split(/\r?\n/)[0]?.trim() ?? 'Candidate User';
    const nameGuess =
      firstLine
        .split(/[-|•,]/)[0]
        ?.replace(/email:.*/i, '')
        .trim()
        .slice(0, 80) || 'Candidate User';

    const emailMatch = EMAIL_REGEX.exec(rawText);
    const phoneMatch = PHONE_REGEX.exec(rawText);
    const phoneDigits = phoneMatch ? phoneMatch[0].replace(/\D/g, '') : '';
    const yearsMatch = YEARS_REGEX.exec(rawText);

    const matchedSkills = KNOWN_SKILLS.filter((skill) =>
      rawText.toLowerCase().includes(skill.toLowerCase()),
    );

    const payload: ParsedResumePayload = {
      candidate: {
        name: nameGuess,
        email: emailMatch ? emailMatch[0] : null,
        phone: phoneDigits.length >= 5 ? phoneDigits : null,
      },
      resume: {
        headline: firstLine.slice(0, 140) || 'Software Engineer',
        yearsExperience: yearsMatch ? Number(yearsMatch[1]) : 3,
        summary: rawText.slice(0, 300),
        skills: matchedSkills.length > 0 ? matchedSkills : ['TypeScript', 'Node.js'],
        experience: [
          {
            company: 'Sample Corp',
            role: 'Software Engineer',
            start: '2021-01',
            end: 'Present',
            highlights: ['Built scalable backend services'],
          },
        ],
        education: [
          {
            institution: 'State University',
            degree: 'B.Tech',
            field: 'Computer Science',
            endYear: 2021,
          },
        ],
        projects: [],
        certifications: [],
      },
      confidence: emailMatch ? 0.92 : 0.78,
    };

    const tokensIn = Math.max(50, Math.ceil(rawText.length / 4));
    const serialized = JSON.stringify(payload);
    const tokensOut = Math.max(40, Math.ceil(serialized.length / 4));

    return {
      content: serialized,
      model: `${req.model}#mock`,
      tokensIn,
      tokensOut,
    };
  }
}
