import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'DocTrace — Chat with your documents',
  description: 'Upload documents and get verified, cited answers.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
