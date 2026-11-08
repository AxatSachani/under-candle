/**
 * The terminal and research pages always use the desktop layout. Phones and tablets render them
 * 1280px wide and zoom out to fit the screen (pinch-zoom still works). Next always adds
 * "initial-scale=1" to the viewport tag, which would pin phones to 1:1 and show only a corner of
 * the page, so this inline script (run before first paint) leaves just the width.
 */
export const FORCE_DESKTOP = `try{var m=document.querySelector('meta[name="viewport"]');if(m)m.setAttribute("content","width=1280")}catch(e){}`;
