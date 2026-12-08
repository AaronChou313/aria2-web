(() => {
  try {
    const saved = localStorage.getItem('ariadeck-theme');
    if (saved === 'light' || saved === 'dark') {
      document.documentElement.dataset.theme = saved;
    }
  } catch {
    // localStorage can be unavailable in private contexts.
  }
})();
