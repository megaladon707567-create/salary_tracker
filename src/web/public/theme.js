// Тема ставится до первой отрисовки, чтобы экран не мигал.
(function () {
  var saved = null;
  try { saved = localStorage.getItem('theme'); } catch (e) { /* хранилище недоступно */ }
  document.documentElement.dataset.theme = saved === 'dark' || saved === 'light'
    ? saved
    : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
})();
