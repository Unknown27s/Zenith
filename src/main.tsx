import React, { Component, lazy, Suspense, useSyncExternalStore, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-500.css';
import '@fontsource/inter/latin-600.css';
import '@fontsource/inter/latin-700.css';
import './theme.css';
import './styles.css';
import './readability.css';
import './workspace.css';

const LiveWorkflows = lazy(() => import('./features/live-workflows/LiveWorkflows'));

function subscribeToHash(update: () => void) {
  window.addEventListener('hashchange', update);
  return () => window.removeEventListener('hashchange', update);
}

function Dashboard() {
  const hash = useSyncExternalStore(subscribeToHash, () => window.location.hash);
  if (hash === '#live-workflows') {
    return <Suspense fallback={<main className="p-8" role="status">Loading Live Workflows…</main>}><LiveWorkflows/></Suspense>;
  }
  return <App/>;
}

class ErrorBoundary extends Component<{children: ReactNode}, {error: boolean}> {
  state = { error: false };
  static getDerivedStateFromError() { return { error: true }; }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error(error, info.componentStack); }
  render() {
    return this.state.error ? (
      <main className="min-h-screen flex flex-col items-center justify-center p-8 bg-surface text-on-surface">
        <h1 className="font-headline text-headline-lg text-primary mb-3">Something interrupted the dashboard.</h1>
        <p className="font-body text-body-md text-on-surface-variant mb-6">Your saved backend records are unaffected.</p>
        <button
          onClick={() => window.location.reload()}
          className="px-gutter-lg py-gutter-sm rounded bg-primary text-on-primary font-label text-label-lg"
        >
          Reload Zenith
        </button>
      </main>
    ) : this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <Dashboard />
    </ErrorBoundary>
  </React.StrictMode>
);
