/*
 * Start-up colour — runs before the first paint.
 * Paints the bare page black so there is no white flash before the start-up
 * screen. ui.js clears it when the start-up screen has gone.
 * Uses the CSSOM (allowed by the CSP); no inline style or script.
 */
(function () {
  try {
    document.documentElement.style.backgroundColor = "#0a0a0a";
  } catch (err) { /* ignore */ }
})();
