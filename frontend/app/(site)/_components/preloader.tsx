"use client";

import { AnimatePresence, motion } from "motion/react";
import { useEffect, useState } from "react";
import { isLite } from "./lite";

const SEEN_KEY = "ofi:intro-seen";
// Runs while the HTML is parsed, before first paint: repeat visitors never see the overlay flash.
const EARLY_SKIP = `try{if(sessionStorage.getItem("${SEEN_KEY}")==="1"||matchMedia("(prefers-reduced-motion: reduce)").matches||document.documentElement.dataset.perf==="lite")document.documentElement.dataset.intro="seen"}catch(e){}`;

/**
 * First-visit intro for the homepage. Progress is real, not a timer: fonts loaded, page loaded
 * and the 3D film compiled (it fires "ofi:film-ready"). Shown once per session and skipped
 * under reduced motion. It never stays longer than 4 seconds.
 */
export function Preloader() {
  // Rendered on the server so it covers the first paint; dropped at once for repeat visits.
  const [visible, setVisible] = useState(true);
  const [done, setDone] = useState({ fonts: false, page: false, film: false });

  useEffect(() => {
    let seen = false;
    try {
      seen = sessionStorage.getItem(SEEN_KEY) === "1";
    } catch {
      // Storage blocked: show the intro, it is short.
    }
    if (seen || window.matchMedia("(prefers-reduced-motion: reduce)").matches || isLite()) {
      setVisible(false);
      return;
    }
    document.fonts?.ready.then(() => setDone((state) => ({ ...state, fonts: true })));
    const onLoad = () => setDone((state) => ({ ...state, page: true }));
    const onFilm = () => setDone((state) => ({ ...state, film: true }));
    if (document.readyState === "complete") onLoad();
    else window.addEventListener("load", onLoad);
    window.addEventListener("ofi:film-ready", onFilm);
    const cap = window.setTimeout(() => setVisible(false), 4000);
    return () => {
      window.removeEventListener("load", onLoad);
      window.removeEventListener("ofi:film-ready", onFilm);
      window.clearTimeout(cap);
    };
  }, []);

  useEffect(() => {
    if (visible) return;
    try {
      sessionStorage.setItem(SEEN_KEY, "1");
    } catch {
      // Not remembered: the intro shows again next visit.
    }
  }, [visible]);

  const progress = (Number(done.fonts) + Number(done.page) + Number(done.film) * 2) / 4;
  useEffect(() => {
    if (progress < 1) return;
    const timer = window.setTimeout(() => setVisible(false), 450);
    return () => window.clearTimeout(timer);
  }, [progress]);

  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: EARLY_SKIP }} />
      <AnimatePresence>
        {visible && (
          <motion.div className="s-preloader" exit={{ opacity: 0, transition: { duration: 0.6, ease: [0.22, 1, 0.36, 1] } }} aria-hidden="true">
            <div className="s-pre-inner">
              <p className="s-pre-label">Syncing order book</p>
              <p className="s-pre-count s-num">
                <motion.span key={Math.round(progress * 4)} initial={{ opacity: 0.4 }} animate={{ opacity: 1 }}>
                  {Math.round(progress * 1000).toLocaleString("en-US")}
                </motion.span>
                <small> / 1,000 levels</small>
              </p>
              <div className="s-pre-bar">
                <motion.span animate={{ scaleX: Math.max(0.04, progress) }} transition={{ duration: 0.5, ease: [0.22, 1, 0.36, 1] }} />
              </div>
              <ul className="s-pre-steps">
                <li className={done.fonts ? "ok" : undefined}>Type</li>
                <li className={done.page ? "ok" : undefined}>Tape</li>
                <li className={done.film ? "ok" : undefined}>Book</li>
              </ul>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
