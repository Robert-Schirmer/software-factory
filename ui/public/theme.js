// Applies the saved theme before the page draws (loaded in <head>), and runs
// the theme switch on the factory's server-rendered pages. The chat app has its
// own switch (ui/src/theme.ts) using the same storage key and attribute.
(function () {
  var KEY = 'software-factory:theme';
  var THEMES = ['system', 'light', 'dark'];
  var LABELS = { system: ['◐', 'System'], light: ['☀', 'Light'], dark: ['☾', 'Dark'] };

  function saved() {
    try {
      var value = localStorage.getItem(KEY);
      return value === 'light' || value === 'dark' ? value : 'system';
    } catch (e) {
      return 'system';
    }
  }
  function apply(theme) {
    if (theme === 'system') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', theme);
    try {
      if (theme === 'system') localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, theme);
    } catch (e) {}
  }
  apply(saved());

  function render(button, theme) {
    var next = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
    button.textContent = LABELS[theme][0] + ' ' + LABELS[theme][1];
    button.title = 'Theme: ' + LABELS[theme][1] + '. Click for ' + LABELS[next][1] + '.';
    button.setAttribute('aria-label', 'Theme: ' + LABELS[theme][1] + '. Switch to ' + LABELS[next][1]);
  }
  document.addEventListener('DOMContentLoaded', function () {
    var buttons = document.querySelectorAll('[data-theme-toggle]');
    Array.prototype.forEach.call(buttons, function (button) {
      render(button, saved());
      button.addEventListener('click', function () {
        var theme = THEMES[(THEMES.indexOf(saved()) + 1) % THEMES.length];
        apply(theme);
        Array.prototype.forEach.call(buttons, function (b) { render(b, theme); });
      });
    });
  });
})();
