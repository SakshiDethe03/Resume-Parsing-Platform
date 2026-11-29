import { useQuery } from '@tanstack/react-query';
import { FolderOpen, UploadCloud } from 'lucide-react';
import { useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { resolveMimeType, runBatchUpload, type UploadProgressSnapshot } from '../lib/upload-engine';

export function NewBatchPage() {
  const navigate = useNavigate();
  const folderInputRef = useRef<HTMLInputElement>(null);

  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: api.getSettings,
  });

  const [sector, setSector] = useState('Technology');
  const [roleTitle, setRoleTitle] = useState('Software Engineer');
  const [templateId, setTemplateId] = useState('default-swe');
  const [delivery, setDelivery] = useState('email');
  const [language, setLanguage] = useState('en');
  const [durationMinutes, setDurationMinutes] = useState(30);
  const [concurrency, setConcurrency] = useState(50);

  const [files, setFiles] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [progress, setProgress] = useState<UploadProgressSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (settings?.defaults) {
      setSector(settings.defaults.sector);
      setRoleTitle(settings.defaults.roleTitle);
      setTemplateId(settings.defaults.templateId);
      setDelivery(settings.defaults.delivery);
      setLanguage(settings.defaults.language);
      setDurationMinutes(settings.defaults.durationMinutes);
    }
  }, [settings]);

  function addSelectedFiles(fileList: FileList | null) {
    if (!fileList) return;
    const valid = Array.from(fileList).filter((f) => resolveMimeType(f) !== null);
    setFiles((prev) => [...prev, ...valid]);
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    addSelectedFiles(e.dataTransfer.files);
  }

  async function handleStartUpload(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (files.length === 0) {
      setError('Select at least one PDF, DOCX, or PNG/JPEG resume file.');
      return;
    }

    setSubmitting(true);
    try {
      const batch = await api.createBatch({
        sector,
        roleTitle,
        templateId,
        delivery,
        settings: { language, durationMinutes },
      });

      await runBatchUpload({
        batchId: batch.id,
        files,
        concurrency,
        onProgress: (snap) => setProgress(snap),
      });

      navigate(`/batches/${batch.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Batch upload failed');
      setSubmitting(false);
    }
  }

  const percent =
    progress && progress.total > 0 ? Math.round((progress.uploaded / progress.total) * 100) : 0;

  return (
    <div className="max-w-4xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-white">New Intake Batch</h1>
        <p className="text-sm text-slate-400">
          Files are SHA-256 hashed in a Web Worker and uploaded straight to GCS with bounded parallel retries.
        </p>
      </div>

      <form onSubmit={handleStartUpload} className="space-y-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 rounded-xl border border-slate-800 bg-slate-900/60 p-5">
          <div>
            <label className="block text-xs font-medium text-slate-400 mb-1">Sector</label>
            <input
              value={sector}
              onChange={(e) => setSector(e.target.value)}
              required
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-400 mb-1">Role Title</label>
            <input
              value={roleTitle}
              onChange={(e) => setRoleTitle(e.target.value)}
              required
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-400 mb-1">Template ID</label>
            <input
              value={templateId}
              onChange={(e) => setTemplateId(e.target.value)}
              required
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-400 mb-1">Delivery Mode</label>
            <input
              value={delivery}
              onChange={(e) => setDelivery(e.target.value)}
              required
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-400 mb-1">Language</label>
            <input
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              required
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-400 mb-1">
              Duration (mins) / Pool Concurrency
            </label>
            <div className="flex gap-2">
              <input
                type="number"
                min={5}
                max={180}
                value={durationMinutes}
                onChange={(e) => setDurationMinutes(Number(e.target.value))}
                className="w-1/2 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
              />
              <input
                type="number"
                min={1}
                max={100}
                value={concurrency}
                onChange={(e) => setConcurrency(Number(e.target.value))}
                title="Parallel GCS upload workers"
                className="w-1/2 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
              />
            </div>
          </div>
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
          className={`rounded-xl border-2 border-dashed p-10 text-center transition ${
            dragging
              ? 'border-indigo-400 bg-indigo-500/10'
              : 'border-slate-700 bg-slate-900/40 hover:border-slate-600'
          }`}
        >
          <UploadCloud className="mx-auto h-10 w-10 text-indigo-400 mb-3" />
          <p className="text-sm font-medium text-white">
            Drag & drop thousands of resumes here (PDF, DOCX, PNG, JPEG)
          </p>
          <p className="text-xs text-slate-400 mt-1 mb-4">
            Up to 500 signed URLs requested per call · client-side SHA-256 dedupe · IndexedDB resumable
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <label className="cursor-pointer rounded-lg bg-slate-800 hover:bg-slate-700 px-3.5 py-2 text-xs font-medium text-white border border-slate-700">
              Select Files
              <input
                type="file"
                multiple
                accept=".pdf,.docx,.png,.jpg,.jpeg"
                onChange={(e) => addSelectedFiles(e.target.files)}
                className="hidden"
              />
            </label>
            <button
              type="button"
              onClick={() => folderInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 px-3.5 py-2 text-xs font-medium text-white border border-slate-700"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              Select Folder
            </button>
            <input
              ref={folderInputRef}
              type="file"
              webkitdirectory=""
              multiple
              onChange={(e) => addSelectedFiles(e.target.files)}
              className="hidden"
            />
            {files.length > 0 && (
              <button
                type="button"
                onClick={() => setFiles([])}
                className="rounded-lg px-3 py-2 text-xs text-slate-400 hover:text-rose-300"
              >
                Clear ({files.length})
              </button>
            )}
          </div>

          {files.length > 0 && (
            <div className="mt-4 inline-flex items-center gap-2 rounded-full bg-indigo-500/15 border border-indigo-500/30 px-3 py-1 text-xs text-indigo-200">
              {files.length} valid resume file{files.length === 1 ? '' : 's'} queued
            </div>
          )}
        </div>

        {progress && (
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-2">
            <div className="flex items-center justify-between text-xs text-slate-300">
              <span className="uppercase tracking-wider font-medium text-indigo-300">
                Phase: {progress.phase}
              </span>
              <span className="font-mono">
                {progress.uploaded} / {progress.total} uploaded ({percent}%) · {progress.deduped} early deduped · {progress.failed} failed
              </span>
            </div>
            <div className="h-2 w-full rounded-full bg-slate-800 overflow-hidden">
              <div
                className="h-full bg-indigo-500 transition-all duration-200"
                style={{ width: `${percent}%` }}
              />
            </div>
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-300">
            {error}
          </div>
        )}

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={submitting || files.length === 0}
            className="rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 px-5 py-2.5 text-sm font-medium text-white transition"
          >
            {submitting ? 'Uploading Batch...' : `Create & Upload ${files.length || ''} Resumes`}
          </button>
        </div>
      </form>
    </div>
  );
}
