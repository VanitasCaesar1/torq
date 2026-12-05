// Applies the saved theme before the first paint, so the page never flashes the wrong one.
// It is inlined into index.html. plugins/torq-html.ts hashes it into the Content-Security-Policy in _headers.
// The key is the one in src/lib/theme.ts, and the colours are the page colours in src/styles/tokens.css
// (scripts/check-tokens.ts compares all three).
;(function () {
  var root = document.documentElement
  var saved = null
  try {
    saved = localStorage.getItem('torq-theme')
  } catch (error) {}
  var dark = saved === 'dark' || (saved !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  root.setAttribute('data-theme', dark ? 'dark' : 'light')
  var meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', dark ? '#0b1020' : '#f5f7fb')
})()
