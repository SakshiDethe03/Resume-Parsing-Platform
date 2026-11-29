import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { StatusBadge } from '../components/Layout';
import { api } from '../lib/api';

export function FailuresPage() {
  const queryClient = useQueryClient();
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const { data, isLoading } = useQuery({
    queryKey: ['failures'],
    queryFn: () => api.listFailures(),
    refetchInterval: 5000,
  });

  const retryMutation = useMutation({
    mutationFn: (ids: string[]) => api.retryFailures(ids),
    onSuccess: () => {
      setSelectedIds(new Set());
      void queryClient.invalidateQueries({ queryKey: ['failures'] });
    },
  });

  const items = data?.items ?? [];

  function toggleOne(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAll() {
    if (selectedIds.size === items.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(items.map((i) => i.id)));
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-white">Failures & Manual Review</h1>
          <p className="text-sm text-slate-400">
            Resumes needing manual email review or failed stages ready for bulk retry.
          </p>
        </div>

        <button
          type="button"
          disabled={selectedIds.size === 0 || retryMutation.isPending}
          onClick={() => retryMutation.mutate(Array.from(selectedIds))}
          className="inline-flex items-center gap-2 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 px-4 py-2 text-sm font-medium text-white transition"
        >
          <RefreshCw className="h-4 w-4" />
          Retry Selected ({selectedIds.size})
        </button>
      </div>

      {isLoading && <div className="text-sm text-slate-400">Loading failures...</div>}

      <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/60">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-slate-800 bg-slate-900 text-xs uppercase tracking-wider text-slate-400">
            <tr>
              <th className="px-4 py-3 w-10">
                <input
                  type="checkbox"
                  checked={items.length > 0 && selectedIds.size === items.length}
                  onChange={toggleAll}
                />
              </th>
              <th className="px-4 py-3">File</th>
              <th className="px-4 py-3">Candidate</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3">Error Code</th>
              <th className="px-4 py-3">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/80">
            {items.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                  No failed or review-pending resumes.
                </td>
              </tr>
            )}
            {items.map((item) => (
              <tr key={item.id} className="hover:bg-slate-800/40">
                <td className="px-4 py-3">
                  <input
                    type="checkbox"
                    checked={selectedIds.has(item.id)}
                    onChange={() => toggleOne(item.id)}
                  />
                </td>
                <td className="px-4 py-3 font-medium text-white">{item.fileName}</td>
                <td className="px-4 py-3 text-slate-300">{item.candidateName ?? '—'}</td>
                <td className="px-4 py-3">
                  <StatusBadge status={item.status} />
                </td>
                <td className="px-4 py-3 font-mono text-xs text-amber-300">
                  {item.errorCode ?? '—'}
                </td>
                <td className="px-4 py-3">
                  <Link
                    to={`/resumes/${item.id}`}
                    className="text-xs font-medium text-indigo-300 hover:text-indigo-200"
                  >
                    Open Review
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
