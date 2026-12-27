import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
    // The translator and Podcast Study pages are still plain HTML in public/ (moved over as they are)
    async rewrites() {
        return [
            { source: '/live', destination: '/live.html' },
            { source: '/podcast', destination: '/podcast.html' }
        ];
    },
    async redirects() {
        // Old addresses keep working
        return [
            { source: '/index.html', destination: '/live', permanent: false },
            { source: '/podcast.html', destination: '/podcast', permanent: false },
            { source: '/live.html', destination: '/live', permanent: false }
        ];
    }
};

export default nextConfig;
