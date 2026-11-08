"use client";

import { useEffect, useState } from "react";

type InstallPrompt = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> };

/**
 * "Install the app": in Chrome and Edge it opens the browser's install dialog; on iPhone and
 * iPad (Safari has no install dialog) it shows the Add to Home Screen steps. Hidden inside the
 * installed app and in browsers that cannot install it.
 */
export function InstallApp() {
  const [prompt, setPrompt] = useState<InstallPrompt | null>(null);
  const [ios, setIos] = useState(false);
  const [installed, setInstalled] = useState(false);
  const [showSteps, setShowSteps] = useState(false);

  useEffect(() => {
    const standalone = window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
    setInstalled(standalone);
    setIos(/iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
    const onPrompt = (event: Event) => {
      event.preventDefault();
      setPrompt(event as InstallPrompt);
    };
    const onInstalled = () => {
      setInstalled(true);
      setPrompt(null);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  if (installed || (!prompt && !ios)) return null;

  return (
    <div className="s-install">
      <button
        type="button"
        className="s-btn s-btn-glass s-btn-sm"
        aria-expanded={ios ? showSteps : undefined}
        onClick={async () => {
          if (prompt) {
            await prompt.prompt();
            if ((await prompt.userChoice).outcome === "accepted") setPrompt(null);
          } else {
            setShowSteps((value) => !value);
          }
        }}
      >
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path d="M8 2v8M4.5 6.5 8 10l3.5-3.5M3 13h10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        Install the app
      </button>
      {showSteps && <p className="s-install-steps">In Safari, tap Share, then Add to Home Screen. Undercandle opens full screen from your home screen.</p>}
    </div>
  );
}
