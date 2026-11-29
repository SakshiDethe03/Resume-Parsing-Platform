import { useEffect, useState } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { Layout } from './components/Layout';
import { api, clearStoredApiKey, getStoredApiKey } from './lib/api';
import { BatchDetailPage } from './pages/BatchDetailPage';
import { BatchesPage } from './pages/BatchesPage';
import { FailuresPage } from './pages/FailuresPage';
import { LoginPage } from './pages/LoginPage';
import { NewBatchPage } from './pages/NewBatchPage';
import { ResumeDetailPage } from './pages/ResumeDetailPage';
import { SettingsPage } from './pages/SettingsPage';

export function App() {
  const [clientName, setClientName] = useState<string | null>(null);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    const existing = getStoredApiKey();
    if (!existing) {
      setChecking(false);
      return;
    }
    api
      .verifyAuth(existing)
      .then((me) => setClientName(me.name))
      .catch(() => {
        clearStoredApiKey();
        setClientName(null);
      })
      .finally(() => setChecking(false));
  }, []);

  if (checking) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center text-sm text-slate-400">
        Verifying session...
      </div>
    );
  }

  return (
    <Routes>
      <Route path="/login" element={<LoginPage onAuthenticated={(name) => setClientName(name)} />} />
      {clientName ? (
        <Route element={<Layout clientName={clientName} />}>
          <Route path="/" element={<BatchesPage />} />
          <Route path="/batches/new" element={<NewBatchPage />} />
          <Route path="/batches/:batchId" element={<BatchDetailPage />} />
          <Route path="/resumes/:resumeId" element={<ResumeDetailPage />} />
          <Route path="/failures" element={<FailuresPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      ) : (
        <Route path="*" element={<Navigate to="/login" replace />} />
      )}
    </Routes>
  );
}
export default App;
