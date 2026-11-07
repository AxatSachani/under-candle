"use client";

import { useEffect } from "react";

/** Shown instead of a page that failed to render: a calm message and a way back, never the error itself. */
export default function PageError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error("[page]", error);
  }, [error]);
  return (
    <main className="page-error">
      <h1>This view needs a refresh</h1>
      <p>Something interrupted the page. Your settings and alerts are safe.</p>
      <div>
        <button type="button" onClick={reset}>Try again</button>
        <button type="button" onClick={() => window.location.reload()}>Reload</button>
      </div>
    </main>
  );
}
