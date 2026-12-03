// Runs first in every app page: Electron already defines window.chrome, so the
// preload's stand-in is installed over it here, and pages learn they are in
// the desktop app (extension-only parts of the settings page are hidden).
(() => {
  if (window.sawChrome) {
    Object.defineProperty(window, 'chrome', { value: window.sawChrome, configurable: true, writable: true });
  }
  window.__sawAppMode = true;
  document.documentElement.classList.add('saw-app');
  const style = document.createElement('style');
  style.textContent = '[data-ext-only] { display: none !important; }';
  document.documentElement.appendChild(style);
})();
