import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Save } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../lib/api';

export function SettingsPage() {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ['settings'],
    queryFn: api.getSettings,
  });

  const [evaloraApiKey, setEvaloraApiKey] = useState('');
  const [sector, setSector] = useState('');
  const [roleTitle, setRoleTitle] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [delivery, setDelivery] = useState('email');
  const [language, setLanguage] = useState('en');
  const [durationMinutes, setDurationMinutes] = useState(30);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    if (data) {
      setSector(data.defaults.sector);
      setRoleTitle(data.defaults.roleTitle);
      setTemplateId(data.defaults.templateId);
      setDelivery(data.defaults.delivery);
      setLanguage(data.defaults.language);
      setDurationMinutes(data.defaults.durationMinutes);
    }
  }, [data]);

  const mutation = useMutation({
    mutationFn: () =>
      api.updateSettings({
        ...(evaloraApiKey.trim() ? { evaloraApiKey: evaloraApiKey.trim() } : {}),
        defaults: { sector, roleTitle, templateId, delivery, language, durationMinutes },
      }),
    onSuccess: () => {
      setEvaloraApiKey('');
      setSavedNotice(true);
      void queryClient.invalidateQueries({ queryKey: ['settings'] });
      setTimeout(() => setSavedNotice(false), 3000);
    },
  });

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    mutation.mutate();
  }

  if (isLoading) {
    return <div className="text-sm text-slate-400">Loading settings...</div>;
  }

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-white">Client Settings</h1>
        <p className="text-sm text-slate-400">
          Configure your Evalora integration key and default batch interview parameters.
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        className="space-y-5 rounded-xl border border-slate-800 bg-slate-900/60 p-6"
      >
        <div>
          <label className="block text-xs font-medium text-slate-400 mb-1">
            Evalora API Key{' '}
            {data?.evaloraApiKeyMasked && (
              <span className="ml-2 font-mono text-emerald-300">
                (Current: {data.evaloraApiKeyMasked})
              </span>
            )}
          </label>
          <input
            type="password"
            value={evaloraApiKey}
            onChange={(e) => setEvaloraApiKey(e.target.value)}
            placeholder="Leave blank to keep existing key"
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-400 mb-1">Default Sector</label>
            <input
              value={sector}
              onChange={(e) => setSector(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-400 mb-1">
              Default Role Title
            </label>
            <input
              value={roleTitle}
              onChange={(e) => setRoleTitle(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-400 mb-1">
              Default Template ID
            </label>
            <input
              value={templateId}
              onChange={(e) => setTemplateId(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-400 mb-1">
              Default Delivery
            </label>
            <input
              value={delivery}
              onChange={(e) => setDelivery(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-400 mb-1">Language</label>
            <input
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-400 mb-1">
              Duration (minutes)
            </label>
            <input
              type="number"
              min={5}
              max={180}
              value={durationMinutes}
              onChange={(e) => setDurationMinutes(Number(e.target.value))}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
        </div>

        {savedNotice && (
          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
            Settings saved.
          </div>
        )}

        <button
          type="submit"
          disabled={mutation.isPending}
          className="inline-flex items-center gap-2 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 px-4 py-2 text-sm font-medium text-white transition"
        >
          <Save className="h-4 w-4" />
          {mutation.isPending ? 'Saving...' : 'Save Settings'}
        </button>
      </form>
    </div>
  );
}
