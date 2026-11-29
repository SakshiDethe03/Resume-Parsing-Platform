import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Plus } from 'lucide-react';
import { Link } from 'react-router-dom';
import { StatusBadge } from '../components/Layout';
import { api } from '../lib/api';

export function BatchesPage() {
  const { data, isLoading, error } = useQuery({
    queryKey: ['batches'],
    queryFn: () => api.listBatches(50, 0),
    refetchInterval: 5000,
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-white">Upload Batches</h1>
          <p className="text-sm text-slate-400">
            Track bulk resume intake, parsing throughput, and Evalora delivery progress.
          </p>
        </div>
        <Link
          to="/batches/new"
          className="inline-flex items-center gap-2 rounded-lg bg-indigo-500 hover:bg-indigo-400 px-4 py-2 text-sm font-medium text-white transition"
        >
          <Plus className="h-4 w-4" />
          New Batch
        </Link>
      </div>

      {isLoading && <div className="text-sm text-slate-400">Loading batches...</div>}
      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-300">
          {error instanceof Error ? error.message : 'Failed to load batches'}
        </div>
      )}

      {data && data.items.length === 0 && (
        <div className="rounded-xl border border-dashed border-slate-700 bg-slate-900/40 p-12 text-center">
          <p className="text-slate-300 font-medium mb-2">No batches uploaded yet</p>
          <p className="text-sm text-slate-400 mb-4">
            Create your first batch and drop hundreds or thousands of PDF/DOCX resumes.
          </p>
          <Link
            to="/batches/new"
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-500 hover:bg-indigo-400 px-4 py-2 text-sm font-medium text-white"
          >
            <Plus className="h-4 w-4" />
            Create Batch
          </Link>
        </div>
      )}

      {data && data.items.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/60">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-800 bg-slate-900 text-xs uppercase tracking-wider text-slate-400">
              <tr>
                <th className="px-4 py-3">Role / Sector</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Files</th>
                <th className="px-4 py-3">Delivered</th>
                <th className="px-4 py-3">Review / Failed</th>
                <th className="px-4 py-3">Created</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {data.items.map((batch) => {
                const delivered = batch.counts.DELIVERED ?? 0;
                const attention =
                  (batch.counts.NEEDS_REVIEW ?? 0) +
                  (batch.counts.FAILED_PARSE ?? 0) +
                  (batch.counts.FAILED_EXTRACT ?? 0) +
                  (batch.counts.FAILED_DELIVERY ?? 0) +
                  (batch.counts.FAILED_UPLOAD ?? 0);
                return (
                  <tr key={batch.id} className="hover:bg-slate-800/40 transition">
                    <td className="px-4 py-3">
                      <div className="font-medium text-white">{batch.roleTitle}</div>
                      <div className="text-xs text-slate-400">
                        {batch.sector} · {batch.templateId}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={batch.status} />
                    </td>
                    <td className="px-4 py-3 font-mono text-slate-200">{batch.totalFiles}</td>
                    <td className="px-4 py-3 font-mono text-emerald-300">{delivered}</td>
                    <td className="px-4 py-3 font-mono text-amber-300">{attention}</td>
                    <td className="px-4 py-3 text-xs text-slate-400">
                      {new Date(batch.createdAt).toLocaleString()}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <Link
                        to={`/batches/${batch.id}`}
                        className="inline-flex items-center gap-1 text-xs font-medium text-indigo-300 hover:text-indigo-200"
                      >
                        Inspect <ArrowRight className="h-3.5 w-3.5" />
                      </Link>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
