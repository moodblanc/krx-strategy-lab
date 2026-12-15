const SITE_ROOT = new URL('./', import.meta.url);

const PRIVATE_PAGE = new URL('private-signals/', SITE_ROOT);
const MENU_ITEMS = [
  { label: '전략별 매수 추천', href: 'private-signals/#recommendations', privateHref: '#recommendations', hint: '미국 · 한국' },
  { label: '모의투자', href: 'private-signals/#paper-panel', privateHref: '#paper-panel', hint: '직접 기록' },
  { label: '백테스팅', href: 'index.html#resultPanel', hint: '실행은 직접' },
  { label: '기본적 분석', href: 'private-signals/#fundamentals', privateHref: '#fundamentals', hint: '연결 상태 표시' },
  { label: '공개 매매 공시', href: 'index.html#filingPanel', hint: '하원 PTR 일부' }
];

function createPrivateDrawer(documentRef, isPrivatePage) {
  const drawer = documentRef.createElement('aside');
  drawer.id = 'site-drawer';
  drawer.className = 'site-sidebar';
  drawer.setAttribute('aria-label', '개인 투자 메뉴');

  const head = documentRef.createElement('div');
  head.className = 'site-sidebar-head';
  const eyebrow = documentRef.createElement('span');
  eyebrow.className = 'site-sidebar-eyebrow';
  eyebrow.textContent = 'MY INVESTMENT';
  const title = documentRef.createElement('strong');
  title.className = 'site-sidebar-title';
  title.textContent = '개인 대시보드';
  head.append(eyebrow, title);
  drawer.appendChild(head);

  const nav = documentRef.createElement('nav');
  nav.className = 'site-sidebar-nav';
  nav.setAttribute('aria-label', '대시보드 화면');
  for (const [index, item] of MENU_ITEMS.entries()) {
    const link = documentRef.createElement('a');
    link.className = 'site-nav-link';
    link.href = isPrivatePage && item.privateHref ? item.privateHref : new URL(item.href, SITE_ROOT).href;
    const number = documentRef.createElement('span');
    number.className = 'site-nav-index';
    number.setAttribute('aria-hidden', 'true');
    number.textContent = String(index + 1).padStart(2, '0');
    const label = documentRef.createElement('span');
    label.className = 'site-nav-copy';
    const name = documentRef.createElement('strong');
    name.textContent = item.label;
    const hint = documentRef.createElement('small');
    hint.textContent = item.hint;
    label.append(name, hint);
    link.append(number, label);
    nav.appendChild(link);
  }
  drawer.appendChild(nav);

  const note = documentRef.createElement('p');
  note.className = 'site-sidebar-note';
  note.textContent = '공개 공시는 미국 하원 PTR의 일부 범위입니다. SEC Form 13F는 아직 연결되지 않았습니다.';
  drawer.appendChild(note);
  return drawer;
}

function createToggle(documentRef) {
  const button = documentRef.createElement('button');
  button.id = 'site-menu-toggle';
  button.className = 'site-menu-toggle';
  button.type = 'button';
  button.setAttribute('aria-label', '주요 메뉴 열기');
  button.setAttribute('aria-controls', 'site-drawer');
  button.setAttribute('aria-expanded', 'false');
  const icon = documentRef.createElement('span');
  icon.className = 'site-menu-icon';
  icon.setAttribute('aria-hidden', 'true');
  for (let index = 0; index < 3; index += 1) icon.appendChild(documentRef.createElement('i'));
  const label = documentRef.createElement('span');
  label.textContent = '메뉴';
  button.append(icon, label);
  return button;
}

export function mountSiteNavigation(documentRef = globalThis.document) {
  if (!documentRef?.body) return null;
  const isPrivatePage = Boolean(documentRef.getElementById('login-form'));
  if (isPrivatePage) documentRef.body.classList.add('private-signals-page');

  let drawer = documentRef.getElementById('site-drawer');
  if (!drawer && isPrivatePage) {
    drawer = createPrivateDrawer(documentRef, isPrivatePage);
    documentRef.body.appendChild(drawer);
  }
  if (!drawer) return null;

  const toggle = createToggle(documentRef);
  const backdrop = documentRef.createElement('div');
  backdrop.id = 'site-menu-backdrop';
  backdrop.className = 'site-menu-backdrop';
  backdrop.hidden = true;
  documentRef.body.prepend(backdrop);
  documentRef.body.prepend(toggle);

  const overlayMode = () => isPrivatePage || Boolean(globalThis.matchMedia?.('(max-width: 850px)').matches);
  const close = (restoreFocus = false) => {
    drawer.classList.remove('is-open');
    toggle.setAttribute('aria-expanded', 'false');
    backdrop.hidden = true;
    documentRef.body.classList.remove('site-menu-open');
    drawer.inert = overlayMode();
    if (restoreFocus) toggle.focus();
  };
  const open = () => {
    drawer.classList.add('is-open');
    toggle.setAttribute('aria-expanded', 'true');
    backdrop.hidden = false;
    documentRef.body.classList.add('site-menu-open');
    drawer.inert = false;
    drawer.querySelector('a')?.focus();
  };
  const onToggle = () => toggle.getAttribute('aria-expanded') === 'true' ? close(true) : open();
  const onKeyDown = (event) => {
    if (event.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') close(true);
  };
  const onResize = () => {
    if (!overlayMode()) close();
    else if (toggle.getAttribute('aria-expanded') !== 'true') drawer.inert = true;
  };

  drawer.inert = overlayMode();
  toggle.addEventListener('click', onToggle);
  backdrop.addEventListener('click', () => close(true));
  drawer.querySelectorAll('a').forEach((link) => link.addEventListener('click', () => close()));
  documentRef.addEventListener('keydown', onKeyDown);
  globalThis.addEventListener?.('resize', onResize);
  onResize();

  return {
    open,
    close,
    destroy() {
      close();
      toggle.removeEventListener('click', onToggle);
      documentRef.removeEventListener('keydown', onKeyDown);
      globalThis.removeEventListener?.('resize', onResize);
      toggle.remove();
      backdrop.remove();
      if (isPrivatePage) drawer.remove();
    }
  };
}

if (typeof document !== 'undefined') mountSiteNavigation();
