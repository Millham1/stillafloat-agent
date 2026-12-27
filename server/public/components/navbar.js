// Still Afloat — Global Site Nav
// Auto-detects English vs Spanish pages (/es/*) and adjusts accordingly.
// Hamburger menu on mobile. Language switcher pill below nav on desktop.
(function () {

  const path     = window.location.pathname;
  const search   = window.location.search || '';
  // Pages that are ONE file for both languages: Spanish is the same address with lang=es (the ten-day
  // forecast, by design since 2026-10-02). Until 2026-12-27 this script judged language by the path
  // alone, so a Spanish forecast wore the English menu and its language link opened the Spanish home page.
  const LANG_PARAM_PAGES = new Set(['/forecast.html']);
  const onLangParamPage = LANG_PARAM_PAGES.has(path);
  // The query string with its lang item set to Spanish or removed; every other item is kept, in order.
  const withLang = (qs, es) => {
    const rest = String(qs).replace(/^\?/, '').split('&').filter(p => p && !/^lang=/i.test(p));
    if (es) rest.push('lang=es');
    return rest.length ? '?' + rest.join('&') : '';
  };
  const isSpanish = path.startsWith('/es/') || path === '/es' || (onLangParamPage && /[?&]lang=es(&|$)/i.test(search));

  // Strict equality on purpose. The previous test used
  // ['', '/', ...].some(s => path.endsWith(s)) — and every string ends with '',
  // so isHome was TRUE on every English page: the home-only quick pills showed
  // site-wide and the corner logo vanished everywhere (Mark, 2026-09-05).
  const isHome = isSpanish
    ? (path === '/es/' || path === '/es' || path === '/es/index.html')
    : (path === '/' || path === '' || path === '/index.html');

  const homeUrl  = isSpanish ? '/es/index.html' : '/index.html';
  // Compute equivalent page URL in the other language
  // Handles /es, /es/, /es/index.html, /es/news.html correctly
  // Pages that have a Spanish (/es/) counterpart
  // Root-relative paths of the English pages that have a Spanish twin at /es + the same path
  // (so /affiliate/clothing.html → /es/affiliate/clothing.html). The release gate reads this list.
  const ES_PAGES = new Set(['/index.html', '/news.html', '/guides.html', '/weather.html', '/webcams.html', '/wheres-my-ship.html', '/vacation-genie.html', '/room-concierge.html', '/cabin-request.html', '/affiliate.html', '/story.html', '/commentary.html', '/commentary-post.html', '/work-with-mark.html', '/track-ship.html', '/subscribe-verified.html', '/subscribe.html', '/privacy.html', '/terms.html', '/favorites.html', '/affiliate/air-travel.html', '/affiliate/cabin-essentials.html', '/affiliate/clothing.html', '/affiliate/cruise-fun.html', '/affiliate/great-ideas.html', '/affiliate/health-at-sea.html', '/affiliate/featured-on-youtube.html']);
  // The Spanish twin of an English path, or null when there is none.
  // One commentary, one page per language, written together by the site (lib/prerender-commentary.ts):
  // /commentary/<slug>.html in English is /es/commentary/<slug>.html in Spanish.
  const COMMENTARY_PIECE = /^\/commentary\/[a-z0-9-]+\.html$/;
  const esTwinOf = (p) => {
    if (p === '/' || p === '' || p === '/index.html') return '/es/index.html';
    if (COMMENTARY_PIECE.test(p)) return '/es' + p;
    return ES_PAGES.has(p) ? '/es' + p : null;
  };
  // The address of this same page in Spanish (with its query string), or null when it has none.
  const esUrlOfThisPage = onLangParamPage
    ? path + withLang(search, true)
    : (esTwinOf(path) ? esTwinOf(path) + search : null);
  let langUrl;
  if (onLangParamPage) {
    // same page, other language: only the lang item of the query string changes
    langUrl = path + withLang(search, !isSpanish);
  } else if (isSpanish) {
    let eng = path.replace(/^\/es(\/.*)?$/, (_m, rest) => rest || '/index.html');
    if (eng === '/' || eng === '') eng = '/index.html';
    // Preserve query string (e.g. ?id=... on story pages) when switching languages
    langUrl = eng + search;
  } else {
    // Fall back to /es/index.html for pages without a Spanish counterpart
    langUrl = esUrlOfThisPage || ('/es/index.html' + search);
  }
  const langLabel = isSpanish ? '🇺🇸 English' : '🌎 En Español';

  // ── Language auto-routing (Mark, 2026-08-29) ──
  // A Spanish-preference browser landing on an EN page gets the ES twin
  // automatically — but only once: the redirect stores a preference, and using
  // the language switcher stores an explicit one, so a deliberate choice of
  // either language always sticks. Pages without an ES twin never redirect.
  const LANG_PREF_KEY = 'sa_lang_pref';
  let langPref = null;
  try { langPref = localStorage.getItem(LANG_PREF_KEY); } catch { /* storage blocked → detect-only */ }
  function rememberLang(lang) {
    try { localStorage.setItem(LANG_PREF_KEY, lang); } catch { /* best-effort */ }
  }
  if (!isSpanish && langPref !== 'en') {
    // Route to ES when the reader has chosen ES (stored pref) OR has no stored
    // choice and their browser prefers Spanish. This keeps working on EVERY
    // EN-page landing (bookmarks, search results, shared links) — only an
    // explicit English choice ('en' pref, via the switcher) turns it off.
    const browserLangs = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || ''];
    const prefersEs = langPref === 'es' || browserLangs.some(l => String(l).toLowerCase().startsWith('es'));
    if (prefersEs && esUrlOfThisPage) {
      rememberLang('es');
      window.location.replace(esUrlOfThisPage);
    }
  }

  // ── The menu (absolute paths) ──
  // One row, grouped by what the visitor came to do (Mark, 2026-12-26, from the outside review of the
  // site: "the large banner, promotional cards and two rows of navigation take up most of the initial
  // desktop screen"). An entry with `items` is a button that opens a short list; one with `href` is a
  // plain link. `short` is the label used where the row has to share the strip with the corner logo
  // (961 to 1149px, which holds the 980px page Mark sees). Home is the logo; it has no button.
  // Mark, 2026-12-26: "commentary should be separate from news. Remove favorites for now" — Commentary has
  // its own button, and Favorites is out of the menu until its new page is ready (planned for late January
  // 2027). The two Favorites pages stay up at their addresses; nothing in the menu opens them.
  const menu = isSpanish ? [
    { label: 'Planea tu Crucero', items: [
      { href: '/es/vacation-genie.html', label: 'Genio de Cruceros' },
      { href: '/es/room-concierge.html', label: 'Concierge de Camarotes' },
      { href: '/es/guides/how-to-choose-your-first-cruise.html', label: 'Tu Primer Crucero' },
    ] },
    { href: '/es/guides.html', label: 'Guías' },
    { href: '/es/news.html',       label: 'Noticias' },
    { href: '/es/commentary.html', label: 'Comentarios' },
    { label: 'Cruceros en Vivo', short: 'En Vivo', items: [
      { href: '/es/wheres-my-ship.html', label: 'Mi Barco' },
      { href: '/es/weather.html',        label: 'Clima en Puertos' },
      { href: '/es/webcams.html',        label: 'Cámaras en Vivo' },
      { href: '/es/storm-watch.html',    label: 'Tormentas' },
    ] },
    { href: '/es/affiliate.html', label: 'Equipo' },
  ] : [
    { label: 'Plan a Cruise', items: [
      { href: '/vacation-genie.html', label: 'Cruise Genie' },
      { href: '/room-concierge.html', label: 'Room Concierge' },
      { href: '/guides/how-to-choose-your-first-cruise.html', label: 'First-Time Cruiser Help' },
    ] },
    { href: '/guides.html', label: 'Cruising Guides', short: 'Guides' },
    { href: '/news.html',       label: 'Cruise News', short: 'News' },
    { href: '/commentary.html', label: 'Commentary' },
    { label: 'Cruise Watch', items: [
      { href: '/wheres-my-ship.html', label: "Where's My Ship?" },
      { href: '/weather.html',        label: 'Port Weather' },
      { href: '/webcams.html',        label: 'Live Port Cams' },
      { href: '/storm-watch.html',    label: 'Storm Watch' },
    ] },
    { href: '/affiliate.html', label: 'Cruise Gear', short: 'Gear' },
  ];
  // Every page the menu opens, in menu order (the phone menu lists them under their group's name).
  const mainLinks = menu.flatMap(m => m.items ? m.items : [m]);
  const lbl = (m) => m.short
    ? `<span class="sa-lbl-full">${m.label}</span><span class="sa-lbl-short">${m.short}</span>`
    : m.label;
  const CARET = '<i class="fa-solid fa-chevron-down sa-caret" aria-hidden="true"></i>';
  const topHTML = (m, i) => m.items
    ? `<span class="sa-nav-group" data-drop="saDrop${i}"><button type="button" class="sa-nav-link sa-nav-top" aria-haspopup="true" aria-expanded="false" aria-controls="saDrop${i}">${lbl(m)}${CARET}</button></span>`
    : `<a href="${m.href}" class="sa-nav-link">${lbl(m)}</a>`;
  // The lists the group buttons open. They are added to the page body, not to the menu bar: a page's top
  // strip may clip what hangs below it, and the bar's own blur would trap a fixed panel.
  const dropsHTML = menu.map((m, i) => m.items
    ? `<div class="sa-nav-drop" id="saDrop${i}" role="group" aria-label="${m.label}">${m.items.map(l => `<a href="${l.href}" class="sa-nav-link sa-drop-link">${l.label}</a>`).join('')}</div>`
    : '').join('');

  const bookLabel = isSpanish ? 'Trabaja Con Mark' : 'Work With Mark';
  const bookUrl   = isSpanish ? '/es/work-with-mark.html' : '/work-with-mark.html';
  const subscribeUrl       = isSpanish ? '/es/subscribe.html' : '/subscribe.html';
  const subscribeLabel     = isSpanish ? '✉ Suscríbete'       : '✉ Subscribe';
  const subscribeLabelFull = isSpanish ? '✉ Suscríbete gratis' : '✉ Subscribe Free';

  // ── Homepage quick-action cards (Mark, 2026-08-31; third card, figures and sizes 2026-12-06) ──
  // Standout cards above the nav block, HOME ONLY: Room Concierge left, Cruise
  // Gear right, and the Cruise Genie between them. Home is the only
  // page without the corner logo, so the top of the strip is free there and
  // nowhere else — hence the isHome gate.
  // Hierarchy per Mark's 2026-08-31 review: recognition (title) → benefit
  // (pale descriptive line) → action (brand-yellow button, navy text). The
  // whole card is one <a>, so the button is a visual cue, not the only target.
  // Mark 2026-12-06: "the CTA's are really small, and I want to add the genie and the butler icons from
  // their respective pages to the CTA's." Each card carries its own page's figure on its right side: the
  // butler cut from the Room Concierge art, Mark as the genie cut from the Cruise Genie art (bust crops of
  // the art already on those pages; nothing new was drawn). Cruise Gear has no figure of its own, so its
  // suitcase sits in the same place.
  const BUTLER = { fig: '/assets/concierge/butler-icon.webp', figW: 330, figH: 418 };
  const GENIE  = { fig: '/assets/genie/genie-icon.webp',      figW: 330, figH: 519 };
  const conciergePill = isSpanish
    ? { href: '/es/room-concierge.html', label: 'Concierge de Camarotes', desc: '¿Qué camarote me conviene más?', btn: 'ENCUENTRA MI CAMAROTE →', title: 'Concierge de Camarotes — gratis', ...BUTLER }
    : { href: '/room-concierge.html', label: 'Room Concierge', desc: 'Which cabin works best for me?', btn: 'FIND MY CABIN →', title: 'Room Concierge — free cabin match', ...BUTLER };
  const gearPill = isSpanish
    ? { href: '/es/affiliate.html', label: 'Equipo de Crucero', desc: 'Empaca más inteligente. Lleva lo que funciona.', btn: 'VER EL EQUIPO →', title: 'Equipo probado en el mar', glyph: 'fa-solid fa-suitcase-rolling' }
    : { href: '/affiliate.html', label: 'Cruise Gear', desc: 'Pack smarter. Bring what works.', btn: 'SEE THE GEAR →', title: 'Gear tested at sea', glyph: 'fa-solid fa-suitcase-rolling' };
  // Cruise Genie card (Mark, 2026-12-06: "build the CTA card on the home page, then center the three").
  // The Spanish card opens the Spanish Genie (its page was built 2026-12-27).
  const geniePill = isSpanish
    ? { href: '/es/vacation-genie.html', label: 'Genio de Cruceros', desc: '¿Qué crucero me conviene más?', btn: 'ENCUENTRA MI CRUCERO →', title: 'Genio de Cruceros — el barco, el camarote y el precio', ...GENIE }
    : { href: '/vacation-genie.html', label: 'Cruise Genie', desc: 'Which cruise works best for me?', btn: 'FIND MY CRUISE →', title: 'Cruise Genie — the ship, the room and the price', ...GENIE };
  const quickCards = [conciergePill, geniePill, gearPill];
  const quickCount = quickCards.length;
  const quickCardHTML = (c) => `
      <a class="sa-quick-pill" href="${c.href}" title="${c.title}">
        <span class="sa-quick-title">${c.label}</span>
        <span class="sa-quick-desc">${c.desc}</span>
        <span class="sa-quick-btn">${c.btn}</span>
        ${c.fig
          ? `<img class="sa-quick-fig" src="${c.fig}" alt="" width="${c.figW}" height="${c.figH}" decoding="async">`
          : `<i class="sa-quick-fig sa-quick-glyph ${c.glyph}" aria-hidden="true"></i>`}
      </a>`;
  // Where the cards go (2026-12-26): a home page that has a slot for them (<div id="sa-quick-cards">, under
  // its opening pitch) gets them there, in the flow of the page. Only a home page without that slot keeps
  // the old place, above the menu.
  // Home page, top bar (Mark, 2026-12-27: "i want the navigation at the very top and the still afloat sized
  // as GPT suggests"). A home page whose first element is <header id="sa-home-top"> gets what every other
  // page has, the logo at the left and the one-row menu beside it, in a compact bar with a smaller logo.
  // That page draws its own planning cards, so the menu draws none.
  const homeTop = isHome ? document.getElementById('sa-home-top') : null;
  const quickSlot = isHome && !homeTop ? document.getElementById('sa-quick-cards') : null;
  const homePillsHTML = isHome && !quickSlot && !homeTop ? `
    <div class="sa-quick-row">${quickCards.map(quickCardHTML).join('')}
    </div>` : '';

  const navHTML = `
    ${homePillsHTML}
    ${isHome && !homeTop ? '' : `
    <a class="sa-logo-home" href="${homeUrl}" title="Still Afloat Home">
      <img src="/assets/images/still_afloat_logo.png" alt="Still Afloat" class="sa-logo-img">
    </a>`}
    <nav class="sa-site-nav" id="saSiteNav">
      <div class="sa-nav-row">
        ${menu.map(topHTML).join('')}
        <a href="${bookUrl}" class="sa-nav-link">${bookLabel}</a>
        <a href="${subscribeUrl}" class="sa-nav-link sa-subscribe-link">${lbl({ label: subscribeLabel, short: subscribeLabel.replace(/^\S+\s/, '') })}</a>
        <span class="sa-nav-sep" aria-hidden="true"></span>
        <a href="${langUrl}" class="sa-nav-link sa-lang-link" title="${langLabel}">${lbl({ label: langLabel, short: isSpanish ? 'English' : 'Español' })}</a>
      </div>
    </nav>
    <button class="sa-hamburger" aria-label="Open menu" aria-expanded="false">
      <i class="fa-solid fa-bars"></i>
    </button>
  `;

  const mobileMenuHTML = `
    <div class="sa-mobile-menu" id="saMobileMenu">
      <button class="sa-mobile-close" aria-label="Close menu">
        <i class="fa-solid fa-xmark"></i>
      </button>
      <a href="${homeUrl}" class="sa-mobile-link">${isSpanish ? 'Inicio' : 'Home'}</a>
      ${menu.map(m => m.items
        ? `<div class="sa-mobile-group">${m.label}</div>${m.items.map(l => `<a href="${l.href}" class="sa-mobile-link sa-mobile-sub">${l.label}</a>`).join('')}`
        : `<a href="${m.href}" class="sa-mobile-link">${m.label}</a>`).join('')}
      <a href="${bookUrl}" class="sa-mobile-link">${bookLabel}</a>
      <a href="${subscribeUrl}" class="sa-mobile-link sa-mobile-subscribe">${subscribeLabelFull}</a>
      <div class="sa-mobile-lang-divider"></div>
      <a href="${langUrl}" class="sa-mobile-link sa-mobile-lang">${langLabel}</a>
    </div>
    <div class="sa-mobile-overlay" id="saMobileOverlay"></div>
  `;

  const navCSS = `
    #navbar-container {
      position: absolute;
      inset: 0;
      pointer-events: none;
      z-index: 10;
    }
    /* Reserve vertical space for the (absolutely-positioned) nav on whatever element
       hosts it, so the bar is a consistent top strip and never overlaps page content.
       Padding works for BOTH block and flex hosts (unlike making the container itself
       reserve height, which collapses to 0 width inside a flex hero). */
    .sa-navbar-host { padding-top: 132px; }
    #navbar-container > * { pointer-events: auto; }

    .sa-logo-home {
      position: absolute;
      top: 18px;
      left: 22px;
      z-index: 20;
      text-decoration: none;
      display: inline-flex;
    }
    .sa-logo-img {
      height: 90px;
      width: auto;
      filter: drop-shadow(0 6px 18px rgba(0,0,0,0.60));
      transition: transform .22s ease;
    }
    .sa-logo-home:hover .sa-logo-img { transform: scale(1.05); }

    /* ── Desktop nav pill ── */
    .sa-site-nav {
      position: absolute;
      top: 22px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 20;
      /* fit-content under-resolved on this absolutely-centered wrap container and
         orphaned one pill per row ("Room Concierge", "En Español" each alone —
         Mark, 2026-08-21). max-content lays each row out whole; the cap still
         lets narrow screens wrap before the hamburger takes over. */
      width: max-content;
      max-width: min(96vw, 1100px);
      display: flex;
      flex-direction: column;
      gap: 5px;
      background: linear-gradient(180deg, rgba(9,72,117,.96), rgba(4,33,66,.96));
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      border: 1px solid rgba(123,214,255,.32);
      border-radius: 24px;
      padding: 10px 14px;
      box-shadow:
        0 18px 40px rgba(0,0,0,.38),
        inset 0 1px 0 rgba(255,255,255,.18),
        inset 0 -1px 0 rgba(0,0,0,.24);
    }
    .sa-site-nav::before {
      content: '';
      position: absolute;
      inset: 0;
      border-radius: 24px;
      padding: 1px;
      background: linear-gradient(135deg, rgba(125,225,255,.38), rgba(255,255,255,.06));
      -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
      -webkit-mask-composite: xor;
      mask-composite: exclude;
      pointer-events: none;
    }

    .sa-nav-row { display: flex; flex-wrap: nowrap; gap: 6px; justify-content: center; align-items: center; }
    /* last resort, set by fitLabels() only when even the short labels do not fit on one line */
    .sa-site-nav.sa-wrap .sa-nav-row { flex-wrap: wrap; }
    .sa-lbl-short { display: none; }
    .sa-site-nav.sa-short .sa-lbl-full { display: none; }
    .sa-site-nav.sa-short .sa-lbl-short { display: inline; }
    .sa-nav-group { display: inline-flex; }
    .sa-nav-top { font-family: inherit; line-height: inherit; cursor: pointer; display: inline-flex; align-items: center; gap: 7px; margin: 0; }
    .sa-caret { font-size: 9px; opacity: .85; transition: transform .2s ease; }
    .sa-nav-group.open .sa-caret { transform: rotate(180deg); }
    .sa-nav-group.open .sa-nav-top, .sa-nav-group.active .sa-nav-top {
      background: rgba(0,119,182,.32); border-color: rgba(93,255,154,.28); color: #5dff9a;
    }
    .sa-nav-sep { flex: 0 0 1px; align-self: stretch; margin: 4px 3px; background: rgba(255,255,255,.28); }
    /* The list a group button opens. It lives in the page body and is placed under its button by script. */
    .sa-nav-drop {
      position: absolute; z-index: 9000; display: none; flex-direction: column; gap: 6px;
      width: max-content; padding: 10px; border-radius: 18px;
      background: linear-gradient(180deg, rgba(9,72,117,.98), rgba(4,33,66,.98));
      border: 1px solid rgba(123,214,255,.45);
      box-shadow: 0 18px 40px rgba(0,0,0,.45), inset 0 1px 0 rgba(255,255,255,.16);
    }
    .sa-nav-drop.open { display: flex; }
    .sa-nav-drop .sa-drop-link { display: block; font-size: 15px; padding: 10px 16px; text-align: left; }
    /* The home cards in the page's own slot */
    .sa-quick-inline { position: relative; z-index: 2; display: flex; flex-wrap: wrap; gap: 22px; justify-content: center; margin: 24px auto 0; }
    @media (min-width: 961px) and (max-width: 1099px) { .sa-quick-inline { gap: 16px; } }
    .sa-quick-inline:empty { display: none; }
    @media (max-width: 960px) {
      .sa-quick-inline { flex-direction: column; align-items: center; gap: 10px; width: min(92vw, 400px); }
    }
    .sa-mobile-group { margin: 16px 6px 8px; color: #ffe58a; font-family: 'Baloo 2', system-ui, sans-serif; font-size: 15px; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; }
    .sa-mobile-sub { margin-left: 14px; }
    .sa-nav-row.sa-secondary {
      border-top: 1px solid rgba(255,255,255,.14);
      padding-top: 5px;
      justify-content: center;
    }

    .sa-nav-link {
      display: inline-block;
      font-size: 13px;
      font-weight: 700;
      padding: 8px 14px;
      border-radius: 14px;
      color: #ffffff;
      text-decoration: none;
      background: rgba(255,255,255,.06);
      border: 1px solid rgba(255,255,255,.08);
      transition: all .2s ease;
      text-shadow: 0 1px 4px rgba(0,0,0,.3);
      white-space: nowrap;
      letter-spacing: .2px;
    }
    .sa-nav-link:hover {
      background: rgba(93,255,154,.16);
      border-color: rgba(93,255,154,.32);
      color: #5dff9a;
      transform: translateY(-1px);
      text-shadow: 0 0 10px rgba(93,255,154,.4);
    }
    .sa-nav-link.active {
      background: rgba(0,119,182,.32);
      border-color: rgba(93,255,154,.28);
      color: #5dff9a;
    }

    /* ── Subscribe CTA ── */
    .sa-subscribe-link {
      background: linear-gradient(135deg, rgba(93,255,154,.18), rgba(93,255,154,.08)) !important;
      border-color: rgba(93,255,154,.45) !important;
      color: #5dff9a !important;
      font-weight: 900 !important;
      letter-spacing: .02em;
    }
    .sa-subscribe-link:hover {
      background: linear-gradient(135deg, rgba(93,255,154,.30), rgba(93,255,154,.15)) !important;
      border-color: #5dff9a !important;
      box-shadow: 0 0 16px rgba(93,255,154,.25) !important;
    }

    /* ── Language switcher — lives inside the nav pill ── */
    .sa-lang-link {
      background: rgba(93,255,154,.10) !important;
      border-color: rgba(93,255,154,.35) !important;
      color: #5dff9a !important;
    }
    .sa-lang-link:hover {
      background: rgba(93,255,154,.22) !important;
      border-color: rgba(93,255,154,.60) !important;
      color: #5dff9a !important;
    }

    /* ── Homepage quick-action cards (above the nav block; home only) ──
       Sized for the page Mark actually sees: his Chrome shows the live site at 150%, a 980px-wide page
       (measured 2026-12-06). Three tiers, each measured in English (three cards) and Spanish (two):
       · 961 to 1239px  three cards of 296px in one row (at 980px the row is 920px of the 941px allowed);
       · 1240px and up  larger cards (340px) and larger type;
       · 960px and down the menu is the hamburger in the top-right corner: the cards stack, full width,
                        starting just below it (a card beside the hamburger ran under it on phones).
       The menu's place under the cards and the strip's height are measured by fitQuick() in injectNav;
       the numbers here are only the first paint. */
    .sa-quick-row {
      position: absolute;
      top: 18px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 20;
      display: flex;
      gap: 22px;
      justify-content: center;
      width: max-content;
      max-width: 96vw;
    }
    .sa-quick-pill {
      position: relative;
      overflow: hidden;
      box-sizing: border-box;
      flex: 0 0 auto;
      display: flex;
      flex-direction: column;
      gap: 7px;
      min-width: 296px;
      min-height: 154px;
      /* the right 112px belongs to the figure */
      padding: 16px 112px 16px 20px;
      border-radius: 22px;
      text-decoration: none;
      cursor: pointer;
      background: linear-gradient(180deg, rgba(9,72,117,.96), rgba(4,33,66,.96));
      border: 2px solid rgba(125,215,255,.55);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      box-shadow: 0 16px 36px rgba(0,0,0,.48), inset 0 1px 0 rgba(255,255,255,.16);
      /* never "all": a size that animates is measured wrong by fitQuick() while it moves */
      transition: transform .22s ease, border-color .22s ease, background .22s ease, box-shadow .22s ease;
    }
    .sa-quick-title {
      white-space: nowrap;
      color: #ffffff;
      font-size: 19px;
      line-height: 1.2;
      font-weight: 900;
      letter-spacing: .02em;
      text-shadow: 0 1px 6px rgba(0,0,0,.35);
    }
    .sa-quick-desc {
      /* takes the width the title and the button set, and wraps inside it (never widens the card) */
      width: 0;
      min-width: 100%;
      color: rgba(222,240,255,.92);
      line-height: 1.35;
      font-size: 14.5px;
      font-weight: 600;
      letter-spacing: .01em;
    }
    .sa-quick-btn {
      align-self: flex-start;
      margin-top: auto;
      padding: 9px 16px;
      border-radius: 12px;
      background: linear-gradient(180deg, #ffca4f, #ffb703);
      color: #07183f;
      font-size: 13.5px;
      font-weight: 900;
      letter-spacing: .05em;
      white-space: nowrap;
      box-shadow: 0 6px 16px rgba(0,0,0,.32), inset 0 1px 0 rgba(255,255,255,.45);
      transition: background .22s ease, box-shadow .22s ease;
    }
    /* The figure: stands on the card's bottom edge, right side. The pale glow lifts the butler's black
       jacket off the navy card. */
    .sa-quick-fig {
      position: absolute;
      right: 8px;
      bottom: 0;
      height: calc(100% - 8px);
      width: auto;
      max-width: 98px;
      object-fit: contain;
      object-position: right bottom;
      pointer-events: none;
      filter: drop-shadow(0 0 5px rgba(170,230,255,.55)) drop-shadow(0 3px 5px rgba(0,0,0,.35));
    }
    /* Cruise Gear has no figure: its suitcase takes the figure's place */
    .sa-quick-glyph {
      height: auto;
      max-width: none;
      bottom: auto;
      top: 50%;
      right: 24px;
      transform: translateY(-50%);
      font-size: 64px;
      color: #5dff9a;
      filter: drop-shadow(0 0 10px rgba(93,255,154,.35));
    }
    .sa-quick-pill:hover {
      transform: translateY(-4px);
      border-color: rgba(160,230,255,.85);
      background: linear-gradient(180deg, rgba(0,119,182,.96), rgba(4,33,66,.96));
      box-shadow: 0 22px 44px rgba(0,0,0,.52), 0 0 18px rgba(125,215,255,.22);
    }
    .sa-quick-pill:hover .sa-quick-btn {
      background: linear-gradient(180deg, #ffd97a, #ffca4f);
      box-shadow: 0 8px 20px rgba(0,0,0,.36), 0 0 14px rgba(255,202,79,.35), inset 0 1px 0 rgba(255,255,255,.5);
    }
    /* When the quick cards are present (home), the nav slides down below them
       and the host reserves the extra height (first paint; fitQuick() then measures). */
    #navbar-container.sa-has-quick .sa-site-nav { top: 192px; }
    .sa-navbar-host.sa-host-quick { padding-top: 316px; }
    @media (min-width: 961px) and (max-width: 1099px) {
      .sa-quick-row { gap: 16px; }
    }
    @media (min-width: 1240px) {
      .sa-quick-row { gap: 24px; }
      .sa-quick-pill { min-width: 340px; min-height: 174px; padding: 20px 128px 20px 24px; gap: 8px; }
      .sa-quick-title { font-size: 22px; }
      .sa-quick-desc { font-size: 16px; }
      .sa-quick-btn { font-size: 14.5px; padding: 10px 18px; }
      .sa-quick-fig { max-width: 112px; right: 10px; }
      .sa-quick-glyph { font-size: 74px; right: 28px; }
      #navbar-container.sa-has-quick .sa-site-nav { top: 212px; }
      .sa-navbar-host.sa-host-quick { padding-top: 336px; }
    }
    @media (max-width: 960px) {
      .sa-quick-row { flex-direction: column; align-items: center; gap: 10px; top: 70px; width: min(92vw, 400px); max-width: none; }
      .sa-quick-pill { width: 100%; min-width: 0; min-height: 108px; padding: 12px 100px 12px 18px; gap: 4px; }
      .sa-quick-title { font-size: 17px; white-space: normal; }
      .sa-quick-desc { font-size: 13.5px; }
      .sa-quick-btn { font-size: 12.5px; padding: 7px 13px; }
      .sa-quick-fig { max-width: 84px; height: calc(100% - 6px); }
      .sa-quick-glyph { height: auto; font-size: 52px; right: 22px; }
      .sa-navbar-host.sa-host-quick { padding-top: 322px; }
      .sa-navbar-host.sa-host-quick.sa-host-quick-3 { padding-top: 440px; }
    }
    /* Smallest phones: the longest button (Spanish) must stay clear of the figure. */
    @media (max-width: 360px) {
      .sa-quick-pill { padding-right: 84px; }
      .sa-quick-btn { font-size: 11.5px; padding: 7px 11px; }
      .sa-quick-fig { max-width: 70px; }
    }

    /* ── Hamburger button ── */
    .sa-hamburger {
      display: none;
      position: absolute;
      top: 14px;
      right: 14px;
      z-index: 30;
      background: linear-gradient(180deg, rgba(9,72,117,.96), rgba(4,33,66,.96));
      border: 1px solid rgba(123,214,255,.32);
      border-radius: 16px;
      padding: 12px 18px;
      cursor: pointer;
      color: white;
      font-size: 22px;
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      box-shadow: 0 8px 24px rgba(0,0,0,.40);
      align-items: center;
      line-height: 1;
    }
    .sa-hamburger:active { transform: scale(0.96); }

    /* ── Mobile slide-down menu ── */
    .sa-mobile-menu {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      z-index: 9999;
      background: linear-gradient(180deg, rgba(4,17,46,.98) 0%, rgba(7,30,70,.98) 100%);
      backdrop-filter: blur(24px);
      -webkit-backdrop-filter: blur(24px);
      border-bottom: 1px solid rgba(123,214,255,.22);
      border-radius: 0 0 28px 28px;
      padding: 72px 20px 28px;
      /* The menu can be taller than a phone screen (12 links) and body scroll is
         locked while it's open — the menu itself must scroll or the bottom links
         (Gear, ES) are unreachable. dvh keeps the cap honest under mobile
         browser chrome; vh is the fallback for older WebKit. */
      box-sizing: border-box; /* padding must count toward the cap or it pokes below the fold */
      max-height: 100vh;
      max-height: 100dvh;
      overflow-y: auto;
      -webkit-overflow-scrolling: touch;
      overscroll-behavior: contain;
      box-shadow: 0 28px 60px rgba(0,0,0,.60);
      transform: translateY(-110%);
      transition: transform 0.34s cubic-bezier(.22,1,.36,1);
      pointer-events: none;
    }
    .sa-mobile-menu.open {
      transform: translateY(0);
      pointer-events: auto;
    }

    .sa-mobile-overlay {
      position: fixed;
      inset: 0;
      background: rgba(0,0,0,.52);
      z-index: 9998;
      opacity: 0;
      transition: opacity 0.3s ease;
      pointer-events: none;
    }
    .sa-mobile-overlay.open {
      opacity: 1;
      pointer-events: auto;
    }

    .sa-mobile-close {
      position: absolute;
      top: 16px;
      right: 16px;
      background: rgba(255,255,255,.10);
      border: 1px solid rgba(255,255,255,.18);
      border-radius: 50%;
      width: 44px;
      height: 44px;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      color: white;
      font-size: 18px;
      transition: background .2s ease;
    }
    .sa-mobile-close:hover { background: rgba(255,255,255,.18); }

    .sa-mobile-link {
      display: flex;
      align-items: center;
      padding: 15px 20px;
      color: white;
      font-family: 'Baloo 2', system-ui, sans-serif;
      font-size: 19px;
      font-weight: 700;
      border-radius: 16px;
      margin-bottom: 8px;
      border: 1px solid rgba(255,255,255,.08);
      background: rgba(255,255,255,.05);
      text-decoration: none;
      transition: all .2s ease;
      min-height: 48px;
    }
    .sa-mobile-link:hover,
    .sa-mobile-link:active {
      background: rgba(93,255,154,.14);
      border-color: rgba(93,255,154,.30);
      color: #5dff9a;
    }

    .sa-mobile-lang-divider {
      height: 1px;
      background: rgba(93,255,154,.22);
      margin: 8px 4px 16px;
    }

    .sa-mobile-lang {
      background: rgba(93,255,154,.10);
      border-color: rgba(93,255,154,.30);
      color: #5dff9a;
      font-size: 17px;
    }
    .sa-mobile-lang:hover,
    .sa-mobile-lang:active {
      background: rgba(93,255,154,.22);
    }

    .sa-mobile-subscribe {
      background: rgba(93,255,154,.12);
      border-color: rgba(93,255,154,.35);
      color: #5dff9a;
      font-weight: 900;
    }
    .sa-mobile-subscribe:hover,
    .sa-mobile-subscribe:active {
      background: rgba(93,255,154,.22);
    }

    /* Reveal animation */
    .reveal {
      opacity: 0;
      transform: translateY(24px);
      transition: opacity .6s cubic-bezier(.22,1,.36,1), transform .6s cubic-bezier(.22,1,.36,1);
    }
    .reveal.visible { opacity: 1; transform: none; }

    .sa-still  { font-family: Pacifico, cursive; color: #FFD300; text-shadow: 0 2px 8px rgba(255,211,0,.30); }
    .sa-afloat { font-family: Pacifico, cursive; color: #6DCFFF; text-shadow: 0 2px 8px rgba(109,207,255,.28); }

    .brand-img    { height: 44px;  width: auto; vertical-align: middle; display: inline-block; }
    .brand-img-sm { height: 30px;  width: auto; vertical-align: middle; display: inline-block; }

    /* Mark 2026-10-20: "The header is not centered and is cutting off the logo" — the page-centred pill grew into the
       corner logo on mid-size windows (at 960px it covered 24px of it). The pill stays centred on the page with the
       logo's width reserved on BOTH sides; between 961 and 1079px it uses compact buttons (585px wide instead of 678);
       at 960px and below the hamburger takes over instead of letting the pill wrap into the logo.
       (Widths as of 2026-12-06 are in the note below.) */
    @media (min-width: 769px) {
      .sa-site-nav { max-width: min(1100px, calc(100vw - 352px)); }
    }
    /* Mark 2026-12-02: "make the still afloat logo bigger and center the navigation bar vertically in the header."
       On wide windows the strip is 144px, the logo 120px tall, and the menu sits in the middle of the strip whatever
       its height. Home keeps its own layout (no corner logo, quick cards above the menu). Below that width the larger
       logo would run into the menu, so narrower windows keep the 90px logo.
       2026-12-06: the English menu gained "Cruise Genie" and is 763px wide (was 678). So that it still never wraps
       and never touches the logo:
       · the large logo starts at 1240px (was 1180);
       · full-size buttons start at 1150px (was 1080);
       · 961 to 1149px uses compact buttons, a little tighter than before (see the widths there). This tier holds
         980px, the page Mark sees with his Chrome at 150%, so the menu must fit beside the 90px logo there;
       · the hamburger still takes over at 960px and below (unchanged).
       The Spanish menu is narrower and fits inside the same tiers. */
    /* 2026-12-26 (Mark: "put the cruise guides into the menu. rename the live stream"): "Guides" joined the menu and
       "Live Streams" became "Live Port Cams". The rows are now seven buttons each (they were six and seven). The
       button says "Guides", not "Cruising Guides": with the full name the two rows need 1,252px between them and the
       980px page has 2 x 626, so it wrapped to three lines there. Measured with "Guides": the English menu is 623px
       from 961 to 1149 (14px clear of the logo at 980, 5px at 961) and 647px from 1150. Spanish is 531px at 980. */
    @media (min-width: 1240px) {
      .sa-navbar-host:not(.sa-host-quick) { padding-top: 144px; }
      .sa-logo-home { top: 12px; }
      .sa-logo-img { height: 120px; }
      #navbar-container:not(.sa-has-quick) .sa-site-nav {
        top: 72px; transform: translate(-50%, -50%);
        max-width: min(1100px, calc(100vw - 440px));
      }
    }
    @media (min-width: 961px) and (max-width: 1149px) {
      .sa-site-nav { padding: 8px 8px; max-width: calc(100vw - 338px); }
      .sa-nav-row { gap: 4px; }
      .sa-nav-link { font-size: 12px; padding: 7px 8px; }
    }
    /* 2026-12-26, one row (see the menu above). Beside the 90px corner logo the bar sits level with the
       logo's middle; fitLabels() switches to the short labels when the full ones do not fit the space the
       logo leaves, so the bar is always one line and never touches the logo. On the home page there is no
       corner logo and the cards are under the pitch, so the bar is the first thing under the banner. */
    /* Beside the corner logo the bar is centred in the space to the logo's right (logo left, menu right, as
       the review drew it): one row of eight does not fit when the logo's width is kept clear on both sides.
       The numbers: the 90px logo ends 157px in and the 120px one 202px in; 10px is kept clear on each side. */
    @media (min-width: 961px) {
      #navbar-container:not(.sa-has-quick):not(.sa-home-bar) .sa-site-nav {
        top: 63px; left: calc(50% + 78px); transform: translate(-50%, -50%); max-width: calc(100% - 177px);
        box-sizing: border-box; /* the limit is the whole bar, its padding included */
      }
    }
    @media (min-width: 1240px) {
      #navbar-container:not(.sa-has-quick):not(.sa-home-bar) .sa-site-nav {
        top: 72px; left: calc(50% + 101px); max-width: calc(100% - 222px);
      }
    }
    @media (min-width: 961px) {
      #navbar-container.sa-home-bar .sa-site-nav { top: 20px; transform: translateX(-50%); max-width: min(96vw, 1100px); box-sizing: border-box; }
      .sa-navbar-host.sa-host-home { padding-top: 92px; }
    }
    /* Home page top bar: the logo at 96px (its art is 75px of that) and the menu level with its middle,
       centred in the space to the logo's right. The logo's art ends 128px in; 12px is kept clear. */
    @media (min-width: 961px) {
      #navbar-container.sa-top-bar .sa-logo-home { top: -3px; left: 6px; }
      #navbar-container.sa-top-bar .sa-logo-img { height: 96px; }
      #navbar-container.sa-top-bar:not(.sa-has-quick):not(.sa-home-bar) .sa-site-nav {
        top: 45px; left: calc(50% + 66px); transform: translate(-50%, -50%); max-width: calc(100% - 156px);
        box-sizing: border-box;
      }
      .sa-navbar-host.sa-host-top { padding-top: 90px; }
    }
    @media (max-width: 960px) {
      .sa-navbar-host { padding-top: 90px; }
      .sa-site-nav  { display: none; }
      .sa-lang-pill { display: none; }
      .sa-hamburger { display: flex; }
      .sa-logo-img  { height: 60px; }
      .sa-navbar-host.sa-host-home { padding-top: 78px; }
      .sa-navbar-host.sa-host-top { padding-top: 78px; }
    }

    /* ── Mobile breakpoint ── */
    @media (max-width: 768px) {
      .sa-navbar-host { padding-top: 90px; }
      .sa-site-nav  { display: none; }
      .sa-lang-pill { display: none; }
      .sa-hamburger { display: flex; }
      .sa-logo-img  { height: 60px; }
    }
  `;

  const style = document.createElement('style');
  style.textContent = navCSS;
  document.head.appendChild(style);

  const mobileWrap = document.createElement('div');
  mobileWrap.innerHTML = mobileMenuHTML;
  document.body.appendChild(mobileWrap);
  const dropWrap = document.createElement('div');
  dropWrap.className = 'sa-nav-drops';
  dropWrap.innerHTML = dropsHTML;
  document.body.appendChild(dropWrap);

  function injectNav() {
    const container = document.getElementById('navbar-container');
    if (!container) return;
    if (container.parentElement) container.parentElement.classList.add('sa-navbar-host');
    if (homeTop) {
      container.classList.add('sa-top-bar');
      if (container.parentElement) container.parentElement.classList.add('sa-host-top');
    } else if (isHome && quickSlot) {
      container.classList.add('sa-home-bar');
      if (container.parentElement) container.parentElement.classList.add('sa-host-home');
      quickSlot.classList.add('sa-quick-inline');
      quickSlot.innerHTML = quickCards.map(quickCardHTML).join('');
    } else if (isHome) {
      container.classList.add('sa-has-quick');
      if (container.parentElement) container.parentElement.classList.add('sa-host-quick');
      if (quickCount === 3) {
        container.classList.add('sa-quick-3');
        if (container.parentElement) container.parentElement.classList.add('sa-host-quick-3');
      }
    }
    container.innerHTML = navHTML;

    // Home: how tall the cards are depends on the language and the window (Spanish labels are longer and
    // wrap sooner), so the menu's place under them and the strip's height are measured, never assumed.
    if (isHome && !quickSlot && !homeTop && typeof window.addEventListener === 'function') {
      const fitQuick = () => {
        const row  = container.querySelector('.sa-quick-row');
        const nav  = container.querySelector('.sa-site-nav');
        const host = container.parentElement;
        if (!row || !host || !row.offsetHeight) return;
        const under = row.offsetTop + row.offsetHeight;
        if (nav && getComputedStyle(nav).display !== 'none') {
          nav.style.top = (under + 20) + 'px';
          host.style.paddingTop = (under + 20 + nav.offsetHeight + 13) + 'px';
        } else {
          host.style.paddingTop = (under + 26) + 'px';
        }
      };
      let fitTimer = null;
      // the menu buttons animate when the window crosses a width tier: measure now and again once they settle
      const fitSoon = () => { fitQuick(); clearTimeout(fitTimer); fitTimer = setTimeout(fitQuick, 320); };
      fitQuick();
      window.addEventListener('resize', fitSoon);
      window.addEventListener('load', fitQuick);
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitQuick);
    }

    // Active page highlight — normalize both sides so /index.html, /, and '' all match
    function normPath(p) {
      return p.replace(/\/index\.html$/, '/').replace(/\/$/, '') || '/';
    }
    const normCurrent = normPath(path);
    container.querySelectorAll('a.sa-nav-link').forEach(a => {
      if (normPath(a.getAttribute('href') || '') === normCurrent) a.classList.add('active');
    });

    // One line, always: full labels where they fit, the short ones where the corner logo leaves less room,
    // and a second line only if even those do not fit. Measured, never assumed (fonts and languages differ).
    const siteNav = container.querySelector('.sa-site-nav');
    const navRow  = siteNav && siteNav.querySelector('.sa-nav-row');
    const fitLabels = () => {
      if (!siteNav || !navRow || typeof getComputedStyle !== 'function') return;
      if (getComputedStyle(siteNav).display === 'none') return;
      siteNav.classList.remove('sa-short', 'sa-wrap');
      if (navRow.scrollWidth > navRow.clientWidth + 1) siteNav.classList.add('sa-short');
      if (navRow.scrollWidth > navRow.clientWidth + 1) siteNav.classList.add('sa-wrap');
    };
    fitLabels();
    if (typeof window.addEventListener === 'function') {
      // the buttons animate when the window crosses a width tier: measure now and again once they settle
      let labelTimer = null;
      window.addEventListener('resize', () => { fitLabels(); clearTimeout(labelTimer); labelTimer = setTimeout(fitLabels, 320); });
      window.addEventListener('load', fitLabels);
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitLabels);
    }

    // The group buttons and their lists. Hover opens one (and closes it shortly after the pointer leaves
    // both the button and the list); a click or a tap opens it and a second one closes it; Escape closes it.
    let openGroup = null;
    let closeTimer = null;
    const panelOf = (g) => document.getElementById(g.getAttribute('data-drop'));
    const placeDrop = (g) => {
      const panel = panelOf(g);
      if (!panel || typeof g.getBoundingClientRect !== 'function') return;
      const r = g.getBoundingClientRect();
      const sx = window.scrollX || 0, sy = window.scrollY || 0;
      panel.style.minWidth = Math.round(r.width) + 'px';
      panel.style.top = Math.round(r.bottom + sy + 8) + 'px';
      const maxLeft = sx + document.documentElement.clientWidth - panel.offsetWidth - 8;
      panel.style.left = Math.round(Math.max(8, Math.min(r.left + sx, maxLeft))) + 'px';
    };
    const closeDrop = (g) => {
      if (!g) return;
      const panel = panelOf(g);
      g.classList.remove('open'); g._clicked = false;
      if (panel) panel.classList.remove('open');
      const b = g.querySelector('.sa-nav-top'); if (b) b.setAttribute('aria-expanded', 'false');
      if (openGroup === g) openGroup = null;
    };
    const openDrop = (g) => {
      clearTimeout(closeTimer);
      if (openGroup && openGroup !== g) closeDrop(openGroup);
      const panel = panelOf(g);
      if (!panel) return;
      g.classList.add('open'); panel.classList.add('open');
      const b = g.querySelector('.sa-nav-top'); if (b) b.setAttribute('aria-expanded', 'true');
      openGroup = g;
      placeDrop(g);
    };
    const closeSoon = (g) => { clearTimeout(closeTimer); closeTimer = setTimeout(() => closeDrop(g), 220); };
    container.querySelectorAll('.sa-nav-group').forEach(g => {
      const panel = panelOf(g);
      const btn = g.querySelector('.sa-nav-top');
      if (!panel || !btn) return;
      const links = Array.from(panel.querySelectorAll('a'));
      links.forEach(a => {
        if (normPath(a.getAttribute('href') || '') === normCurrent) { a.classList.add('active'); g.classList.add('active'); }
      });
      g.addEventListener('mouseenter', () => openDrop(g));
      g.addEventListener('mouseleave', () => closeSoon(g));
      panel.addEventListener('mouseenter', () => clearTimeout(closeTimer));
      panel.addEventListener('mouseleave', () => closeSoon(g));
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        if (g.classList.contains('open') && g._clicked) { closeDrop(g); return; }
        openDrop(g); g._clicked = true;
        // a keyboard press (no pointer position) moves into the list
        if (e.detail === 0 && links[0]) links[0].focus();
      });
      panel.addEventListener('keydown', (e) => {
        const at = links.indexOf(document.activeElement);
        if (e.key === 'Escape') { closeDrop(g); btn.focus(); }
        else if (e.key === 'ArrowDown' && links.length) { e.preventDefault(); links[(at + 1) % links.length].focus(); }
        else if (e.key === 'ArrowUp' && links.length) { e.preventDefault(); links[(at - 1 + links.length) % links.length].focus(); }
        else if (e.key === 'Tab') { e.preventDefault(); closeDrop(g); btn.focus(); }
      });
    });
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('click', (e) => {
        if (!openGroup) return;
        const panel = panelOf(openGroup);
        if (openGroup.contains(e.target) || (panel && panel.contains(e.target))) return;
        closeDrop(openGroup);
      });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && openGroup) closeDrop(openGroup); });
    }
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('resize', () => { if (openGroup) placeDrop(openGroup); });
    }

    // Hamburger toggle
    const hamburger  = container.querySelector('.sa-hamburger');
    const mobileMenu = document.getElementById('saMobileMenu');
    const overlay    = document.getElementById('saMobileOverlay');
    const closeBtn   = mobileMenu && mobileMenu.querySelector('.sa-mobile-close');

    function openMenu() {
      if (!mobileMenu || !overlay) return;
      mobileMenu.classList.add('open');
      overlay.classList.add('open');
      hamburger && hamburger.setAttribute('aria-expanded', 'true');
      document.body.style.overflow = 'hidden';
    }
    function closeMenu() {
      if (!mobileMenu || !overlay) return;
      mobileMenu.classList.remove('open');
      overlay.classList.remove('open');
      hamburger && hamburger.setAttribute('aria-expanded', 'false');
      document.body.style.overflow = '';
    }

    if (hamburger) hamburger.addEventListener('click', openMenu);
    if (closeBtn)  closeBtn.addEventListener('click', closeMenu);
    if (overlay)   overlay.addEventListener('click', closeMenu);
    document.querySelectorAll('.sa-mobile-link').forEach(l =>
      l.addEventListener('click', closeMenu)
    );

    // Using the switcher is an explicit language choice — it overrides the
    // browser-language auto-redirect from then on, in both directions.
    document.querySelectorAll('.sa-lang-link, .sa-mobile-lang').forEach(l =>
      l.addEventListener('click', () => rememberLang(isSpanish ? 'en' : 'es'))
    );

    // Scroll reveal
    const io = new IntersectionObserver(entries => {
      entries.forEach(e => {
        if (e.isIntersecting) { e.target.classList.add('visible'); io.unobserve(e.target); }
      });
    }, { threshold: 0.08 });
    document.querySelectorAll('.reveal').forEach(el => io.observe(el));
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectNav);
  } else {
    injectNav();
  }
})();
