// Runs first in every app page: Electron already defines window.chrome, so the
// preload's stand-in is installed over it here, and pages learn they are in
// the desktop app (extension-only parts of the settings page are hidden) and
// which OS they are on (for the title bar layout).
(() => {
  if (window.sawChrome) {
    Object.defineProperty(window, 'chrome', { value: window.sawChrome, configurable: true, writable: true });
  }
  window.__sawAppMode = true;
  document.documentElement.classList.add('saw-app');
  if (window.sawApp?.platform) document.documentElement.dataset.platform = window.sawApp.platform;
  // Let the window frame (title bar buttons, background) match the page.
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const report = () => window.sawApp?.setTheme?.(dark.matches);
  report();
  dark.addEventListener('change', report);
  const style = document.createElement('style');
  style.textContent = '[data-ext-only] { display: none !important; }';
  document.documentElement.appendChild(style);
})();
