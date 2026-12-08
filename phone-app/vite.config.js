import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The Mac script (../iphone-location.mjs) serves dist/ at /phone/.
export default defineConfig({ base: '/phone/', plugins: [react()] });
