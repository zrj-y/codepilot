export default function WorkbenchPage() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-background p-6 text-foreground">
      <div className="max-w-md space-y-2 text-center">
        <p className="font-mono text-xs uppercase tracking-widest text-primary">CodePilot</p>
        <h1 className="text-xl font-semibold tracking-tight">
          Autonomous Coding &amp; Sandbox Workbench
        </h1>
        <p className="text-sm text-muted-foreground">
          Frontend foundation initialized. Ready for SSE stream hook and split-pane IDE panels.
        </p>
      </div>
    </main>
  );
}
