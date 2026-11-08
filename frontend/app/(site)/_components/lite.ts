/**
 * "Lite" mode for slow connections and low-end devices. Any one of these turns it on: Data Saver,
 * a 2G/3G connection, 2 GB of memory or less, 2 CPU cores or fewer. Decided once, before first paint, by
 * LITE_SCRIPT (inlined in the site layout), which marks <html data-perf="lite">. Components read
 * the mark with isLite(): the homepage film skips the WebGL download, canvases draw a single
 * still frame and the CSS drops blur effects. Add ?lite=1 to any URL to preview it.
 */
export const LITE_SCRIPT = `try{var n=navigator,c=n.connection||{};if(/[?&]lite=1/.test(location.search)||c.saveData||/(^|-)[23]g$/.test(c.effectiveType||"")||(n.deviceMemory&&n.deviceMemory<=2)||(n.hardwareConcurrency&&n.hardwareConcurrency<=2))document.documentElement.dataset.perf="lite"}catch(e){}`;

export const isLite = () => typeof document !== "undefined" && document.documentElement.dataset.perf === "lite";

/** Device pixel ratio for decorative canvases: full sharpness normally, 1x in lite mode. */
export const canvasDpr = () => (isLite() ? 1 : Math.min(window.devicePixelRatio || 1, 2));
