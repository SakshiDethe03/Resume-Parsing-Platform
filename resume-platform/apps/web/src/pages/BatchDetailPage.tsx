import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Activity, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { StatusBadge } from '../components/Layout';
import { api, subscribeBatchSse } from '../lib/api';
import type { ResumeListItem } from '../lib/types';

const STATUS_OPTIONS = [
  '',
  'PENDING_UPLOAD',
  'UPLOADED',
  'TEXT_EXTRACTED',
  'PARSED',
  'DELIVERED',
  'NEEDS_REVIEW',
  'FAILED_UPLOAD',
  'FAILED_PARSE',
  'FAILED_EXTRACT',
  'FAILED_DELIVERY',
];

const columnHelper = createColumnHelper<ResumeListItem>();
const EMPTY_ROWS: ResumeListItem[] = [];

export function BatchDetailPage() {
  const { batchId = '' } = useParams();
  const queryClient = useQueryClient();
  const [statusFilter, setStatusFilter] = useState('');
  const [searchText, setSearchText] = useState('');
  const [sseConnected, setSseConnected] = useState(false);

  const summaryQuery = useQuery({
    queryKey: ['batch-summary', batchId],
    queryFn: () => api.getBatchSummary(batchId),
    enabled: Boolean(batchId),
  });

  const resumesQuery = useQuery({
    queryKey: ['batch-resumes', batchId, statusFilter, searchText],
    queryFn: () =>
      api.listBatchResumes(batchId, {
        status: statusFilter || undefined,
        q: searchText || undefined,
        limit: 500,
      }),
    enabled: Boolean(batchId),
    placeholderData: keepPreviousData,
  });

  useEffect(() => {
    if (!batchId) return;
    return subscribeBatchSse(
      batchId,
      (ev) => {
        if (ev.type === 'snapshot') {
          queryClient.setQueryData(['batch-summary', batchId], ev.data);
        } else {
          void queryClient.invalidateQueries({ queryKey: ['batch-summary', batchId] });
          void queryClient.invalidateQueries({ queryKey: ['batch-resumes', batchId] });
        }
      },
      setSseConnected,
    );
  }, [batchId, queryClient]);

  const summary = summaryQuery.data;
  const counts = summary?.counts ?? {};
  const total = summary?.totalFiles ?? 0;
  const delivered = counts.DELIVERED ?? 0;
  const parsed = (counts.PARSED ?? 0) + delivered;
  const extracted = (counts.TEXT_EXTRACTED ?? 0) + parsed;
  const uploaded = (counts.UPLOADED ?? 0) + extracted;
  const review = counts.NEEDS_REVIEW ?? 0;
  const failed =
    (counts.FAILED_UPLOAD ?? 0) +
    (counts.FAILED_PARSE ?? 0) +
    (counts.FAILED_EXTRACT ?? 0) +
    (counts.FAILED_DELIVERY ?? 0);

  const elapsedSec = summary
    ? Math.max(1, (Date.now() - new Date(summary.createdAt).getTime()) / 1000)
    : 1;
  const ratePerSec = delivered / elapsedSec;
  const remaining = Math.max(0, total - delivered - failed - review);
  const etaSeconds = ratePerSec > 0.01 ? Math.round(remaining / ratePerSec) : null;

  const columns = useMemo(
    () => [
      columnHelper.accessor('fileName', {
        header: 'File',
        cell: (info) => (
          <Link
            to={`/resumes/${info.row.original.id}`}
            className="font-medium text-indigo-300 hover:text-indigo-200 truncate block max-w-[220px]"
          >
            {info.getValue()}
          </Link>
        ),
      }),
      columnHelper.accessor('candidateName', {
        header: 'Candidate',
        cell: (info) => info.getValue() ?? <span className="text-slate-500">—</span>,
      }),
      columnHelper.accessor('candidateEmail', {
        header: 'Email',
        cell: (info) => info.getValue() ?? <span className="text-amber-300 text-xs">Missing</span>,
      }),
      columnHelper.accessor('status', {
        header: 'Status',
        cell: (info) => <StatusBadge status={info.getValue()} />,
      }),
      columnHelper.accessor('errorCode', {
        header: 'Note / Error',
        cell: (info) => (
          <span className="text-xs font-mono text-slate-400">{info.getValue() ?? '—'}</span>
        ),
      }),
      columnHelper.accessor('attempts', {
        header: 'Attempts',
        cell: (info) => <span className="font-mono text-xs">{info.getValue()}</span>,
      }),
    ],
    [],
  );

  const rowsData = resumesQuery.data?.items ?? EMPTY_ROWS;
  const table = useReactTable({
    data: rowsData,
    columns,
    getRowId: (row) => row.id,
    getCoreRowModel: getCoreRowModel(),
  });

  const tableRows = table.getRowModel().rows;
  const parentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    parentRef.current?.scrollTo({ top: 0 });
  }, [statusFilter, searchText]);

  const rowVirtualizer = useVirtualizer({
    count: tableRows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 46,
    overscan: 12,
    useFlushSync: false,
    getItemKey: (index) => tableRows[index]?.id ?? index,
  });

  if (summaryQuery.isLoading) {
    return <div className="text-sm text-slate-400">Loading batch dashboard...</div>;
  }

  if (!summary) {
    return <div className="text-sm text-rose-300">Batch not found.</div>;
  }

  const stageBars = [
    { label: 'Uploaded', value: uploaded, color: 'bg-violet-500' },
    { label: 'Text Extracted', value: extracted, color: 'bg-indigo-500' },
    { label: 'AI Parsed', value: parsed, color: 'bg-sky-500' },
    { label: 'Delivered', value: delivered, color: 'bg-emerald-500' },
    { label: 'Needs Review', value: review, color: 'bg-amber-500' },
    { label: 'Failed', value: failed, color: 'bg-rose-500' },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-semibold text-white">{summary.roleTitle}</h1>
            <StatusBadge status={summary.status} />
          </div>
          <p className="text-xs text-slate-400 mt-1">
            {summary.sector} · Template {summary.templateId} · {summary.totalFiles} files · Tokens:{' '}
            {summary.tokensIn.toLocaleString()} in / {summary.tokensOut.toLocaleString()} out
          </p>
        </div>

        <div className="flex items-center gap-3 text-xs">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 border ${
              sseConnected
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : 'border-slate-700 bg-slate-800 text-slate-400'
            }`}
          >
            <Activity className="h-3.5 w-3.5" />
            {sseConnected ? 'SSE Live' : 'SSE Connecting'}
          </span>
          <span className="rounded-lg bg-slate-900 border border-slate-800 px-3 py-1 font-mono text-slate-300">
            {ratePerSec.toFixed(1)}/s · ETA {etaSeconds !== null ? `${etaSeconds}s` : '—'}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {stageBars.map((bar) => (
          <div
            key={bar.label}
            className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-2"
          >
            <div className="text-xs text-slate-400">{bar.label}</div>
            <div className="text-2xl font-semibold font-mono text-white">{bar.value}</div>
            <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
              <div
                className={`h-full ${bar.color} transition-all`}
                style={{ width: `${total > 0 ? Math.min(100, (bar.value / total) * 100) : 0}%` }}
              />
            </div>
          </div>
        ))}
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="relative flex-1 min-w-[240px]">
            <Search className="h-4 w-4 text-slate-500 absolute left-3 top-2.5" />
            <input
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="Search candidate name, email, or file..."
              className="w-full rounded-lg border border-slate-700 bg-slate-950 pl-9 pr-3 py-2 text-sm text-white placeholder-slate-500"
            />
          </div>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
          >
            <option value="">All statuses</option>
            {STATUS_OPTIONS.filter(Boolean).map((st) => (
              <option key={st} value={st}>
                {st}
              </option>
            ))}
          </select>
          <div className="text-xs text-slate-400 font-mono">
            Showing {rowsData.length} of {resumesQuery.data?.total ?? 0}
          </div>
        </div>

        <div className="border border-slate-800 rounded-lg overflow-hidden">
          <div className="grid grid-cols-6 bg-slate-900 border-b border-slate-800 px-4 py-2.5 text-xs uppercase tracking-wider text-slate-400 font-medium">
            {table.getHeaderGroups().map((hg) =>
              hg.headers.map((header) => (
                <div key={header.id}>
                  {flexRender(header.column.columnDef.header, header.getContext())}
                </div>
              )),
            )}
          </div>

          <div ref={parentRef} className="h-[440px] overflow-auto bg-slate-950/60">
            {tableRows.length === 0 ? (
              <div className="h-full flex items-center justify-center text-sm text-slate-400">
                {resumesQuery.isFetching ? 'Filtering resumes...' : 'No resumes match the selected filter.'}
              </div>
            ) : (
              <div
                style={{
                  height: `${rowVirtualizer.getTotalSize()}px`,
                  position: 'relative',
                }}
              >
                {rowVirtualizer.getVirtualItems().map((vRow) => {
                  const row = tableRows[vRow.index];
                  if (!row) return null;
                  return (
                    <div
                      key={row.id}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vRow.size}px`,
                        transform: `translateY(${vRow.start}px)`,
                      }}
                      className="grid grid-cols-6 items-center px-4 text-sm border-b border-slate-800/60 hover:bg-slate-900/60"
                    >
                      {row.getVisibleCells().map((cell) => (
                        <div key={cell.id} className="truncate pr-2">
                          {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
