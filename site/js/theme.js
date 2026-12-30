// Runs before the first paint: the theme chosen last time, and a class for "scripts work".
(() => {
  const root = document.documentElement;
  root.classList.add('js');
  try {
    const theme = localStorage.getItem('photo-commander-site.theme');
    if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
  } catch {
    // site data is blocked: the page stays dark
  }
})();
