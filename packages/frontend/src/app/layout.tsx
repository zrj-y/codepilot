import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'CodePilot · Autonomous Coding & Sandbox Workbench',
  description:
    'Isolated Docker/gVisor coding agent workbench with live test-fix loops, Monaco side-by-side diffs, and human approval gates.',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-background font-sans text-foreground selection:bg-primary/25 selection:text-foreground">
        {children}
      </body>
    </html>
  );
}
