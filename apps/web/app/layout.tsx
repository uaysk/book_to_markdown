import type { Metadata } from 'next';
import { Space_Grotesk, IBM_Plex_Mono } from 'next/font/google';
import 'katex/dist/katex.min.css';
import '@book2md/ui/styles/globals.css';
import { Toaster } from '@book2md/ui/components/ui/sonner';
import './globals.css';

const headingFont = Space_Grotesk({ subsets: ['latin'], variable: '--font-display' });
const monoFont = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--font-code' });

export const metadata: Metadata = {
  title: 'Book OCR to Markdown',
  description: 'VLM OCR pipeline dashboard'
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ko" className="dark">
      <body className={`${headingFont.variable} ${monoFont.variable}`}>
        {children}
        <Toaster richColors position="top-right" />
      </body>
    </html>
  );
}
