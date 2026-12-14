import { Component, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { ToastProvider } from './components/primitives/Toast';
import { consolePage, useConsoleLocation, type ConsolePage } from './core/navigation';
import { PreferencesProvider, useI18n } from './core/preferences';
import PreviewPage from './pages/preview/PreviewPage';
import PreviewLibraryPage from './pages/preview/PreviewLibraryPage';
import DomainPage from './pages/domain/DomainPage';
import EvidencePage from './pages/evidence/EvidencePage';
import LaunchWorkspace from './pages/experiments/LaunchWorkspace';
import HarnessPage from './pages/harness/HarnessPage';
import TracePage from './pages/observability/TracePage';
import VersionPage from './pages/observability/VersionPage';
import EvolvePage from './pages/personal/EvolvePage';
import PluginLibraryPage from './pages/plugins/PluginLibraryPage';
import RunsPage from './pages/runs/RunsPage';
import Shell from './shell/Shell';
import './styles.css';

// Page shells can render on the first navigation frame. Heavy widgets and
// data load within their page so the content region never loses its layout.
const pages: Record<ConsolePage, ComponentType> = {
  domain: DomainPage,
  evidence: EvidencePage,
  evolve: EvolvePage,
  harness: HarnessPage,
  launch: LaunchWorkspace,
  plugins: PluginLibraryPage,
  runs: RunsPage,
  submit: LaunchWorkspace,
  trace: TracePage,
  version: VersionPage,
};

class PageBoundary extends Component<{ children: ReactNode; message: string; reload: string }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="page">
        <div className="error flex flex-wrap items-center gap-3" role="alert">
          <p>{this.props.message}</p>
          <button className="btn" type="button" onClick={() => window.location.reload()}>{this.props.reload}</button>
        </div>
      </div>
    );
  }
}

function Console() {
  const url = useConsoleLocation();
  const { t } = useI18n();
  const route = consolePage(url) ?? 'runs';
  const preview = url.searchParams.get('preview') === '1';
  const Page = preview && route === 'domain' ? PreviewPage
    : preview && route === 'plugins' ? PreviewLibraryPage : pages[route];
  return (
    <Shell page={route}>
      <PageBoundary key={route} message={t('This page couldn’t load.', '此页面加载失败。')}
        reload={t('Reload Console', '重新加载 Console')}>
        <Page />
      </PageBoundary>
    </Shell>
  );
}

const root = document.getElementById('console-root');
if (!root) throw new Error('Console root is unavailable');
createRoot(root).render(<PreferencesProvider><ToastProvider><Console /></ToastProvider></PreferencesProvider>);
