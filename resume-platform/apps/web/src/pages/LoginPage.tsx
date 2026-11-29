import { KeyRound } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, setStoredApiKey } from '../lib/api';

export function LoginPage({ onAuthenticated }: { onAuthenticated: (name: string) => void }) {
  const [apiKey, setApiKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();

  async function submitKey(keyToUse: string) {
    setError(null);
    setLoading(true);
    try {
      const me = await api.verifyAuth(keyToUse);
      setStoredApiKey(keyToUse);
      onAuthenticated(me.name);
      navigate('/', { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setLoading(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!apiKey.trim()) {
      setError('Please enter your client API key');
      return;
    }
    void submitKey(apiKey.trim());
  }

  return (
    <div className="min-h-screen bg-slate-950 flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900/90 p-8 shadow-2xl">
        <div className="flex items-center gap-3 mb-6">
          <div className="h-10 w-10 rounded-xl bg-indigo-500 flex items-center justify-center text-white">
            <KeyRound className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-xl font-semibold text-white">Resume Intake Platform</h1>
            <p className="text-xs text-slate-400">Sign in with your client API key</p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="apiKey" className="block text-sm font-medium text-slate-300 mb-1.5">
              Client API Key
            </label>
            <input
              id="apiKey"
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="Enter x-api-key..."
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {error && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 px-4 py-2.5 text-sm font-medium text-white transition"
          >
            {loading ? 'Verifying...' : 'Sign in'}
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={() => {
              setApiKey('dev-local-api-key');
              void submitKey('dev-local-api-key');
            }}
            className="w-full rounded-lg border border-slate-700 hover:bg-slate-800 px-4 py-2 text-xs font-medium text-slate-300 transition"
          >
            Use local dev key (dev-local-api-key)
          </button>
        </form>
      </div>
    </div>
  );
}
