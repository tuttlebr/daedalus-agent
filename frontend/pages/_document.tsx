import { Head, Html, Main, NextScript } from 'next/document';

import { branding } from '@/generated/branding';
import { readFileSync } from 'node:fs';

// The iOS Home Screen sheet can show a monogram even when Safari can fetch
// the PNG. Embed the generated icons in the server-rendered document so the
// sheet needs no network request, session or service worker.
function touchIcon(file: string) {
  return `data:image/png;base64,${readFileSync(file, 'base64')}`;
}

const lightIcon = touchIcon('public/apple-touch-icon.png');
const darkIcon = touchIcon('public/apple-touch-icon-dark.png');

export default function Document() {
  return (
    <Html lang="en">
      <Head>
        {/* Icons */}
        <link
          rel="apple-touch-icon"
          type="image/png"
          sizes="180x180"
          href={lightIcon}
          data-dark={darkIcon}
        />
        <link
          rel="icon"
          type="image/png"
          sizes="32x32"
          href={branding.assets['/icons/icon-32x32.png']}
        />
        <link
          rel="icon"
          type="image/png"
          sizes="16x16"
          href={branding.assets['/icons/icon-16x16.png']}
        />

        {/* Web App Manifest */}
        <link rel="manifest" href={branding.manifest} />

        {/* PWA Meta */}
        <meta name="application-name" content="Daedalus" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta
          name="apple-mobile-web-app-status-bar-style"
          content="black-translucent"
        />
        <meta name="apple-mobile-web-app-title" content="Daedalus" />
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="description" content="AI Agent Interface" />
        {/* Browser chrome, including Safari's web-app title bar, matches the
            canvas from the first paint. The script below applies an explicit
            Light or Dark choice; useTheme keeps both tags current. */}
        <meta
          name="theme-color"
          media="(prefers-color-scheme: light)"
          content="#ffffff"
        />
        <meta
          name="theme-color"
          media="(prefers-color-scheme: dark)"
          content="#161d27"
        />

        {/* Windows */}
        <meta name="msapplication-TileColor" content="#161d27" />
        <meta
          name="msapplication-TileImage"
          content={branding.assets['/icons/icon-144x144.png']}
        />
      </Head>
      <body className="bg-dark-bg-primary text-dark-text-primary antialiased">
        {/* Prevent flash of wrong theme */}
        <script
          dangerouslySetInnerHTML={{
            __html: `
          var mode;
          try {
            var s = JSON.parse(localStorage.getItem('ui-settings') || '{}');
            mode = s && s.state && s.state.lightMode;
          } catch(e) {}
          try {
            var dark = mode === 'dark' || (mode !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
            document.documentElement.classList.toggle('dark', dark);
            document.documentElement.dataset.theme = dark ? 'dark' : 'light';
            var icon = document.querySelector('link[rel="apple-touch-icon"]');
            if (icon) {
              icon.dataset.light = icon.href;
              if (dark) icon.href = icon.dataset.dark;
            }
            var canvas = getComputedStyle(document.documentElement).getPropertyValue('--bg-canvas').trim();
            if (canvas) {
              document.querySelectorAll('meta[name="theme-color"]').forEach(function (meta) {
                meta.setAttribute('content', canvas);
              });
            }
          } catch(e) {}
          try {
            if (s && s.state && s.state.reduceTransparency) document.documentElement.dataset.transparency = 'reduced';
          } catch(e) {}
          try {
            var standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
            if (standalone) document.documentElement.setAttribute('data-app-display-mode', 'standalone');
          } catch(e) {}
        `,
          }}
        />
        <Main />
        <NextScript />
      </body>
    </Html>
  );
}
