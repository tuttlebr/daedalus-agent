import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Toaster } from 'react-hot-toast';

import type { AppProps } from 'next/app';
import Head from 'next/head';
import { useRouter } from 'next/router';

import { useTheme } from '@/hooks/useTheme';

import { registerServiceWorker, setOnUpdateAvailable } from '@/utils/app/pwa';
import { reportError } from '@/utils/errorReporter';

import { AuthProvider } from '@/components/auth';
import { ErrorBoundary } from '@/components/error/ErrorBoundary';
import { InstallPrompt } from '@/components/pwa/InstallPrompt';
import { OfflineIndicator } from '@/components/pwa/OfflineIndicator';
import { UpdateToast } from '@/components/pwa/UpdateToast';

import '@/styles/app.css';

function App({ Component, pageProps }: AppProps<{}>) {
  const router = useRouter();
  // Applies the appearance to the document, including the theme-color tag
  // that _document renders and sets before hydration.
  useTheme();
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 5 * 60 * 1000,
            gcTime: 10 * 60 * 1000,
            retry: 1,
            refetchOnWindowFocus: false,
          },
        },
      }),
  );
  const [showUpdateToast, setShowUpdateToast] = useState(false);

  useEffect(() => {
    registerServiceWorker();
    setOnUpdateAvailable(() => setShowUpdateToast(true));

    const onRejection = (event: PromiseRejectionEvent) => {
      reportError(event.reason ?? new Error('Unhandled promise rejection'), {
        source: 'unhandled-rejection',
      });
    };
    const onError = (event: ErrorEvent) => {
      reportError(event.error ?? new Error(event.message), {
        source: 'window-error',
      });
    };
    window.addEventListener('unhandledrejection', onRejection);
    window.addEventListener('error', onError);
    return () => {
      window.removeEventListener('unhandledrejection', onRejection);
      window.removeEventListener('error', onError);
    };
  }, []);

  return (
    <div>
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:top-0 focus:left-0 focus:z-50 focus:bg-action focus:text-on-action focus:px-4 focus:py-2 focus:rounded-br-lg"
      >
        Skip to main content
      </a>
      <Head>
        <title>Daedalus</title>
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content"
        />
      </Head>
      <Toaster
        toastOptions={{
          success: {
            iconTheme: {
              primary: 'var(--text-secondary)',
              secondary: 'var(--bg-surface)',
            },
          },
          error: {
            iconTheme: {
              primary: 'var(--text-primary)',
              secondary: 'var(--accent-neutral)',
            },
          },
          style: {
            maxWidth: 500,
            background: 'rgb(var(--panel))',
            color: 'rgb(var(--label))',
            border: '1px solid rgb(var(--separator))',
            borderRadius: '12px',
            fontSize: '14px',
          },
        }}
        containerStyle={{
          top: 'max(1rem, calc(env(safe-area-inset-top) + 20px))',
          left: 'max(1rem, env(safe-area-inset-left))',
          right: 'max(1rem, env(safe-area-inset-right))',
        }}
      />
      {router.pathname === '/' ? <InstallPrompt /> : <OfflineIndicator />}
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <ErrorBoundary resetKey={router.asPath}>
            <Component {...pageProps} />
          </ErrorBoundary>
        </AuthProvider>
      </QueryClientProvider>
      {showUpdateToast && <UpdateToast />}
    </div>
  );
}

export default App;
