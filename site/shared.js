import labels from './i18n.js';
import config from './config.js';

const menu = document.querySelector('.mobile-nav');
document.addEventListener('click', event => {
  if (!menu.contains(event.target) || event.target.closest('a')) menu.open = false;
});
menu.addEventListener('focusout', event => {
  if (!menu.contains(event.relatedTarget)) menu.open = false;
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && menu.open) {
    menu.open = false;
    menu.querySelector('summary').focus();
  }
});

export function navigation(lang) {
  const summary = menu.querySelector('summary');
  summary.setAttribute('aria-label', labels[lang][summary.dataset.navLabel]);
  const home = document.querySelector('#duck-demo');
  for (const link of document.querySelectorAll('[data-nav]')) {
    link.textContent = labels[lang][link.dataset.nav];
    if (link.hostname === location.hostname) {
      const url = new URL(link.href);
      if (home && (url.pathname === location.pathname || url.pathname.endsWith('/index.html'))) {
        link.href = url.hash || '#top';
        continue;
      }
      url.searchParams.set('lang', lang);
      link.href = url.href;
    }
  }
  for (const link of menu.querySelectorAll('[data-local]')) link.remove();
  for (const link of [...document.querySelectorAll('#role-links a[href^="#"]')].reverse()) {
    const local = link.cloneNode(true);
    local.dataset.local = '';
    menu.querySelector('nav').prepend(local);
  }
}

export function sizes(text) {
  return text.replace(/\{(\w+Size)\}/g, (_, key) => config[key]);
}

export function clipboard(t, prefix = '') {
  const feedback = document.createElement('span');
  feedback.className = 'copy-feedback';
  feedback.setAttribute('aria-live', 'polite');
  document.body.append(feedback);
  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-copy]');
    if (!button) return;
    const code = document.getElementById(button.dataset.copy);
    const label = button.querySelector('span');
    const original = label.dataset.i18n || prefix + 'copy';
    let ok = false;
    try {
      await navigator.clipboard.writeText(code.textContent);
      ok = true;
    } catch {
      const selection = getSelection();
      selection.selectAllChildren(code);
      try { ok = document.execCommand('copy'); } catch { ok = false; }
    }
    button.classList.toggle('done', ok);
    feedback.textContent = label.textContent = t(prefix + (ok ? 'copied' : 'copyFail'));
    clearTimeout(button.timer);
    button.timer = setTimeout(() => {
      button.classList.remove('done');
      label.textContent = t(original);
    }, 1800);
  });
}

export function lightbox(closeLabel) {
  const box = document.querySelector('#lightbox');
  const image = box.querySelector('img');
  document.addEventListener('click', event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
    const trigger = event.target.closest('[data-zoom]');
    if (!trigger) return;
    event.preventDefault();
    const source = trigger.querySelector('img');
    image.src = source?.currentSrc || source?.src || trigger.href;
    image.alt = source?.alt || trigger.textContent;
    box.setAttribute('aria-label', image.alt);
    box.querySelector('button').ariaLabel = closeLabel();
    box.showModal();
    box.scrollTo(0, 0);
  });
  box.addEventListener('click', event => {
    if (event.target !== image) box.close();
  });
}
