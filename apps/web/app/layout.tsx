import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { RuntimeModeProvider } from '../src/features/runtime/mode-context';
import './globals.css';

export const metadata: Metadata = {
  title: 'NEXUS Operations Center',
  description: 'Replay-first operations workbench',
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <body>
        <RuntimeModeProvider>{children}</RuntimeModeProvider>
      </body>
    </html>
  );
}
