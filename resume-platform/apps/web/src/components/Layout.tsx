import { AlertTriangle, FileUp, Layers, LogOut, Settings } from 'lucide-react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { clearStoredApiKey } from '../lib/api';

export function StatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    DELIVERED: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
    COMPLETED: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
    PARSED: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
    TEXT_EXTRACTED: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30',
    UPLOADED: 'bg-violet-500/15 text-violet-300 border-violet-500/30',
    PROCESSING: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30',
    UPLOADING: 'bg-violet-500/15 text-violet-300 border-violet-500/30',
    PENDING_UPLOAD: 'bg-slate-700/60 text-slate-300 border-slate-600',
    NEEDS_REVIEW: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    COMPLETED_WITH_ERRORS: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    FAILED_UPLOAD: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
    FAILED_PARSE: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
    FAILED_EXTRACT: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
    FAILED_DELIVERY: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
    FAILED: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  };

  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${
        styles[status] ?? 'bg-slate-800 text-slate-300 border-slate-700'
      }`}
    >
      {status}
    </span>
  );
}

export function Layout({ clientName }: { clientName: string }) {
  const navigate = useNavigate();

  const navClass = ({ isActive }: { isActive: boolean }) =>
    `flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition ${
      isActive
        ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/30'
        : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
    }`;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      <header className="border-b border-slate-800/80 bg-slate-900/70 backdrop-blur sticky top-0 z-20">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-6">
            <Link to="/" className="flex items-center gap-2.5 font-semibold tracking-tight text-white">
              <span className="h-8 w-8 rounded-lg bg-indigo-500 flex items-center justify-center text-sm font-bold text-white">
                RP
              </span>
              <span>Resume Intake</span>
            </Link>
            <nav className="hidden sm:flex items-center gap-1">
              <NavLink to="/" end className={navClass}>
                <Layers className="h-4 w-4" />
                Batches
              </NavLink>
              <NavLink to="/batches/new" className={navClass}>
                <FileUp className="h-4 w-4" />
                New Batch
              </NavLink>
              <NavLink to="/failures" className={navClass}>
                <AlertTriangle className="h-4 w-4" />
                Failures & Review
              </NavLink>
              <NavLink to="/settings" className={navClass}>
                <Settings className="h-4 w-4" />
                Settings
              </NavLink>
            </nav>
          </div>

          <div className="flex items-center gap-3">
            <span className="hidden md:inline-block rounded-md bg-slate-800 px-2.5 py-1 text-xs text-slate-300 border border-slate-700">
              {clientName}
            </span>
            <button
              type="button"
              onClick={() => {
                clearStoredApiKey();
                navigate('/login', { replace: true });
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white transition"
            >
              <LogOut className="h-3.5 w-3.5" />
              Sign out
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 mx-auto w-full max-w-7xl px-4 sm:px-6 py-6">
        <Outlet />
      </main>
    </div>
  );
}
