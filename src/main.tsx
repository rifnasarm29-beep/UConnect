import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { ViewportProvider } from './hooks/useViewport.ts';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <ViewportProvider>
      <App />
    </ViewportProvider>
  </ErrorBoundary>
);
