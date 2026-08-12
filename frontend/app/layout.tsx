import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'FinClaw — Financial Research Agent',
  description: 'Autonomous financial research powered by AI',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
