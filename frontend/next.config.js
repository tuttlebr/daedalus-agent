const path = require('path');
const {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_BUILD,
} = require('next/constants');
const { generateBranding } = require('./scripts/generate-branding');

const nextConfig = {
  output: 'standalone',
  outputFileTracingRoot: path.join(__dirname),
  typescript: {
    ignoreBuildErrors: false,
  },
  // Image optimization configuration. /_next/image is unauthenticated and the
  // app renders no remote next/image sources, so allow no remote patterns: a
  // pattern would let any visitor make the server fetch (and follow redirects
  // from) those hosts, and a port-less localhost pattern matches every port.
  images: {
    // Enable modern image formats
    formats: ['image/avif', 'image/webp'],
    // Device sizes for responsive images
    deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048],
    // Image sizes for responsive images
    imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
    contentSecurityPolicy: "default-src 'self'; script-src 'none'; sandbox;",
  },
  modularizeImports: {
    '@tabler/icons-react': {
      transform: '@tabler/icons-react/dist/esm/icons/{{member}}',
    },
  },
  async rewrites() {
    return [
      // Some Apple clients still probe the precomposed name first.
      {
        source: '/apple-touch-icon-precomposed.png',
        destination: '/apple-touch-icon.png',
      },
      // OpenAI/Anthropic compatible paths. The handlers answer 404 unless the
      // operator enables them with DAEDALUS_COMPAT_API_ENABLED.
      {
        source: '/v1/chat/completions',
        destination: '/api/v1/chat/completions',
      },
      { source: '/v1/responses', destination: '/api/v1/responses' },
      { source: '/v1/messages', destination: '/api/v1/messages' },
      { source: '/v1/models', destination: '/api/v1/models' },
    ];
  },
  // PWA configuration
  async headers() {
    return [
      {
        source: '/sw.js',
        headers: [
          {
            key: 'Service-Worker-Allowed',
            value: '/',
          },
          {
            key: 'Cache-Control',
            value: 'no-cache',
          },
        ],
      },
      // SECURITY: Restrict outbound connections and prevent common web attacks.
      // Production Mermaid does not require eval. Next.js development source
      // maps do, so unsafe-eval is limited to the development server.
      // unsafe-inline remains temporarily for Pages Router bootstrap scripts;
      // replace it with request-scoped nonces before removing this exception.
      {
        source: '/:path*',
        headers: [
          {
            key: 'Content-Security-Policy',
            value:
              // HTML previews intentionally embed verified source images from
              // changing publishers. Daybook previews additionally load the
              // pinned Cheltenham stylesheet and font assets from g1.nyt.com;
              // keep active-resource access narrowed to that one origin.
              `default-src 'self'; script-src 'self'${
                process.env.NODE_ENV === 'development' ? " 'unsafe-eval'" : ''
              } 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://g1.nyt.com; img-src 'self' data: blob: https:; font-src 'self' data: https://g1.nyt.com; connect-src 'self'${
                process.env.NODE_ENV === 'development' ? ' ws:' : ''
              } wss:; object-src 'none'; frame-src 'none'; worker-src 'self' blob:; manifest-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self';`,
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'X-XSS-Protection',
            value: '1; mode=block',
          },
          {
            key: 'Permissions-Policy',
            value:
              'camera=(), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=()',
          },
        ],
      },
    ];
  },
};

module.exports = (phase) => {
  // Generate before compilation, including Docker builds. Production startup
  // must keep the manifest/worker consistent with the already-compiled pages.
  if (phase === PHASE_DEVELOPMENT_SERVER || phase === PHASE_PRODUCTION_BUILD) {
    return generateBranding(__dirname).then(() => nextConfig);
  }
  return nextConfig;
};
