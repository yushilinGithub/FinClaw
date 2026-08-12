import type { Config } from 'tailwindcss';

const config: Config = {
  content: ['./app/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Matching FinClaw's TUI palette
        primary: '#258bff',
        'primary-light': '#a5cfff',
        bg: '#0d0d0d',
        surface: '#1a1a1a',
        'surface-2': '#242424',
        border: '#303030',
        muted: '#a6a6a6',
        info: '#6CB6FF',
      },
      animation: {
        'spin-slow': 'spin 1.5s linear infinite',
        pulse: 'pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite',
      },
    },
  },
  plugins: [],
};

export default config;
