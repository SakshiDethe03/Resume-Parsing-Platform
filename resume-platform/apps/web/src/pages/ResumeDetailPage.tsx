import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Send } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { StatusBadge } from '../components/Layout';
import { api } from '../lib/api';
import type { ParsedResumePayload } from '../lib/types';

export function ResumeDetailPage() {
  const { resumeId = '' } = useParams();
  const queryClient = useQueryClient();

  const { data, isLoading } = useQuery({
    queryKey: ['resume-detail', resumeId],
    queryFn: () => api.getResumeDetail(resumeId),
    enabled: Boolean(resumeId),
  });

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [headline, setHeadline] = useState('');
  const [yearsExperience, setYearsExperience] = useState<string>('');
  const [summary, setSummary] = useState('');
  const [skillsText, setSkillsText] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (data?.parsedData) {
      setName(data.parsedData.candidate.name ?? '');
      setEmail(data.parsedData.candidate.email ?? '');
      setPhone(data.parsedData.candidate.phone ?? '');
      setHeadline(data.parsedData.resume.headline ?? '');
      setYearsExperience(
        data.parsedData.resume.yearsExperience !== null &&
          data.parsedData.resume.yearsExperience !== undefined
          ? String(data.parsedData.resume.yearsExperience)
          : '',
      );
      setSummary(data.parsedData.resume.summary ?? '');
      setSkillsText((data.parsedData.resume.skills ?? []).join(', '));
    }
  }, [data]);

  const saveMutation = useMutation({
    mutationFn: (deliverNow: boolean) => {
      const existing = data?.parsedData;
      const phoneDigits = phone.replace(/\D/g, '');
      const payload: ParsedResumePayload = {
        candidate: {
          name: name.trim() || 'Candidate',
          email: email.trim() || null,
          phone: phoneDigits.length >= 5 ? phoneDigits.slice(0, 20) : null,
        },
        resume: {
          headline: headline.trim(),
          yearsExperience: yearsExperience ? Number(yearsExperience) : null,
          summary: summary.trim(),
          skills: skillsText
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          experience: existing?.resume.experience ?? [],
          education: existing?.resume.education ?? [],
          projects: existing?.resume.projects ?? [],
          certifications: existing?.resume.certifications ?? [],
        },
        confidence: existing?.confidence ?? 1.0,
      };
      return api.updateResume(resumeId, payload, deliverNow);
    },
    onSuccess: (res) => {
      setNotice(`Saved (${res.status}). Delivery triggered: ${res.deliveryTriggered ? 'Yes' : 'No'}`);
      void queryClient.invalidateQueries({ queryKey: ['resume-detail', resumeId] });
    },
  });

  if (isLoading) return <div className="text-sm text-slate-400">Loading resume...</div>;
  if (!data) return <div className="text-sm text-rose-300">Resume not found.</div>;

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    saveMutation.mutate(true);
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div className="space-y-1">
          <Link
            to={`/batches/${data.batchId}`}
            className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> Back to Batch
          </Link>
          <div className="flex items-center gap-3">
            <h1 className="text-xl font-semibold text-white">{data.fileName}</h1>
            <StatusBadge status={data.status} />
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-5 space-y-4">
          <h2 className="text-sm font-semibold text-slate-200 uppercase tracking-wider">
            Source & Audit Timeline
          </h2>
          <dl className="grid grid-cols-2 gap-3 text-xs">
            <div>
              <dt className="text-slate-500">Storage Key</dt>
              <dd className="font-mono text-slate-300 break-all">{data.fileKey}</dd>
            </div>
            <div>
              <dt className="text-slate-500">SHA-256</dt>
              <dd className="font-mono text-slate-300 break-all">{data.contentHash ?? '—'}</dd>
            </div>
            <div>
              <dt className="text-slate-500">Model / Confidence</dt>
              <dd className="font-mono text-slate-300">
                {data.model ?? '—'} ({data.confidence ?? '—'})
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Error Code</dt>
              <dd className="font-mono text-amber-300">{data.errorCode ?? 'None'}</dd>
            </div>
          </dl>

          <div className="border-t border-slate-800 pt-4">
            <h3 className="text-xs font-medium text-slate-400 mb-2">Pipeline Events</h3>
            <div className="space-y-2 max-h-64 overflow-auto">
              {data.events.length === 0 && (
                <div className="text-xs text-slate-500">No events recorded yet.</div>
              )}
              {data.events.map((ev) => (
                <div
                  key={ev.eventId}
                  className="flex items-center justify-between rounded-lg bg-slate-950/70 px-3 py-2 text-xs border border-slate-800"
                >
                  <span className="font-mono text-indigo-300">{ev.eventType}</span>
                  <span className="text-slate-500">
                    {new Date(ev.occurredAt).toLocaleTimeString()}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>

        <form
          onSubmit={handleSubmit}
          className="rounded-xl border border-slate-800 bg-slate-900/60 p-5 space-y-4"
        >
          <h2 className="text-sm font-semibold text-slate-200 uppercase tracking-wider">
            Review & Edit Parsed Resume
          </h2>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Candidate Name</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">
                Candidate Email (required for Evalora)
              </label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="candidate@example.com"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Phone (digits only)</label>
              <input
                value={phone}
                inputMode="numeric"
                onChange={(e) => setPhone(e.target.value.replace(/\D/g, ''))}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Years Experience</label>
              <input
                type="number"
                value={yearsExperience}
                onChange={(e) => setYearsExperience(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">Headline</label>
            <input
              value={headline}
              onChange={(e) => setHeadline(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">Skills (comma-separated)</label>
            <input
              value={skillsText}
              onChange={(e) => setSkillsText(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">Summary</label>
            <textarea
              rows={4}
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>

          {notice && (
            <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
              {notice}
            </div>
          )}

          <button
            type="submit"
            disabled={saveMutation.isPending || data.status === 'DELIVERED'}
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 px-4 py-2 text-sm font-medium text-white transition"
          >
            <Send className="h-4 w-4" />
            {saveMutation.isPending ? 'Saving...' : 'Save & Re-send to Evalora'}
          </button>
        </form>
      </div>
    </div>
  );
}
