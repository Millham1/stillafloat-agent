// Still Afloat — Global Site Nav
// Auto-detects English vs Spanish pages (/es/*) and adjusts accordingly.
// Hamburger menu on mobile. Language switcher pill below nav on desktop.
(function () {

  const path     = window.location.pathname;
  const isSpanish = path.startsWith('/es/') || path === '/es';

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
  const ES_PAGES = new Set(['/index.html', '/news.html', '/weather.html', '/webcams.html', '/wheres-my-ship.html', '/room-concierge.html', '/cabin-request.html', '/affiliate.html', '/story.html', '/commentary.html', '/commentary-post.html', '/work-with-mark.html', '/track-ship.html', '/subscribe-verified.html', '/subscribe.html', '/privacy.html', '/terms.html', '/favorites.html', '/affiliate/air-travel.html', '/affiliate/cabin-essentials.html', '/affiliate/clothing.html', '/affiliate/cruise-fun.html', '/affiliate/great-ideas.html', '/affiliate/health-at-sea.html', '/affiliate/featured-on-youtube.html']);
  // The Spanish twin of an English path, or null when there is none.
  const esTwinOf = (p) => {
    if (p === '/' || p === '' || p === '/index.html') return '/es/index.html';
    return ES_PAGES.has(p) ? '/es' + p : null;
  };
  let langUrl;
  if (isSpanish) {
    let eng = path.replace(/^\/es(\/.*)?$/, (_m, rest) => rest || '/index.html');
    if (eng === '/' || eng === '') eng = '/index.html';
    langUrl = eng;
  } else {
    // Fall back to /es/index.html for pages without a Spanish counterpart
    langUrl = esTwinOf(path) || '/es/index.html';
  }
  // Preserve query string (e.g. ?id=... on story pages) when switching languages
  langUrl = langUrl + window.location.search;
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
    const esTwin = esTwinOf(path);
    if (prefersEs && esTwin) {
      rememberLang('es');
      window.location.replace(esTwin + window.location.search);
    }
  }

  // ── Nav links (absolute paths) ──
  const mainLinks = isSpanish ? [
    { href: '/es/index.html',          label: 'Inicio'       },
    { href: '/es/news.html',           label: 'Noticias'     },
    { href: '/es/weather.html',        label: 'Clima'        },
    { href: '/es/webcams.html',        label: 'Cámaras'      },
    { href: '/es/wheres-my-ship.html', label: 'Mi Barco'     },
    { href: '/es/room-concierge.html', label: 'Concierge'    },
    { href: '/es/favorites.html',      label: 'Favoritos'    },
    { href: '/es/commentary.html',     label: 'Comentarios'  },
    { href: '/es/affiliate.html',      label: 'Equipo'       },
  ] : [
    { href: '/index.html',         label: 'Home'        },
    { href: '/news.html',          label: 'Cruise News'  },
    { href: '/weather.html',       label: 'Weather'      },
    { href: '/webcams.html',       label: 'Live Streams' },
    { href: '/wheres-my-ship.html',label: "Where's My Ship?" },
    { href: '/room-concierge.html',label: 'Room Concierge' },
    { href: '/favorites.html',     label: 'Favorites'    },
    { href: '/commentary.html',    label: 'Commentary'  },
    { href: '/affiliate.html',     label: 'Gear'        },
  ];

  const bookLabel = isSpanish ? 'Trabaja Con Mark' : 'Work With Mark';
  const bookUrl   = isSpanish ? '/es/work-with-mark.html' : '/work-with-mark.html';
  const subscribeUrl       = isSpanish ? '/es/subscribe.html' : '/subscribe.html';
  const subscribeLabel     = isSpanish ? '✉ Suscríbete'       : '✉ Subscribe';
  const subscribeLabelFull = isSpanish ? '✉ Suscríbete gratis' : '✉ Subscribe Free';

  // ── Homepage quick-action pills (Mark, 2026-08-31) ──
  // Two standout pills flanking the nav block, HOME ONLY: Room Concierge left,
  // Cruise Gear right. Home is the only page without the corner logo, so the
  // left slot is free there and nowhere else — hence the isHome gate.
  // Hierarchy per Mark's 2026-08-31 review: recognition (title) → benefit
  // (pale descriptive line) → action (brand-yellow button, navy text). The
  // whole pill is one <a>, so the button is a visual cue, not the only target.
  const conciergePill = isSpanish
    ? { href: '/es/room-concierge.html', label: 'Concierge de Camarotes', desc: '¿Qué camarote me conviene más?', btn: 'ENCUENTRA MI CAMAROTE →', title: 'Concierge de Camarotes — gratis' }
    : { href: '/room-concierge.html', label: 'Room Concierge', desc: 'Which cabin works best for me?', btn: 'FIND MY CABIN →', title: 'Room Concierge — free cabin match' };
  const gearPill = isSpanish
    ? { href: '/es/affiliate.html', label: 'Equipo de Crucero', desc: 'Empaca más inteligente. Lleva lo que funciona.', btn: 'VER EL EQUIPO →', title: 'Equipo probado en el mar' }
    : { href: '/affiliate.html', label: 'Cruise Gear', desc: 'Pack smarter. Bring what works.', btn: 'SEE THE GEAR →', title: 'Gear tested at sea' };
  const homePillsHTML = isHome ? `
    <div class="sa-quick-row">
      <a class="sa-quick-pill" href="${conciergePill.href}" title="${conciergePill.title}">
        <span class="sa-quick-title"><i class="fa-solid fa-bed"></i>${conciergePill.label}</span>
        <span class="sa-quick-desc">${conciergePill.desc}</span>
        <span class="sa-quick-btn">${conciergePill.btn}</span>
      </a>
      <a class="sa-quick-pill" href="${gearPill.href}" title="${gearPill.title}">
        <span class="sa-quick-title"><i class="fa-solid fa-suitcase-rolling"></i>${gearPill.label}</span>
        <span class="sa-quick-desc">${gearPill.desc}</span>
        <span class="sa-quick-btn">${gearPill.btn}</span>
      </a>
    </div>` : '';

  const navHTML = `
    ${homePillsHTML}
    ${isHome ? '' : `
    <a class="sa-logo-home" href="${homeUrl}" title="Still Afloat Home">
      <img src="/assets/images/still_afloat_logo.png" alt="Still Afloat" class="sa-logo-img">
    </a>`}
    <nav class="sa-site-nav" id="saSiteNav">
      <div class="sa-nav-row">
        ${mainLinks.slice(0, 6).map(l => `<a href="${l.href}" class="sa-nav-link">${l.label}</a>`).join('')}
      </div>
      <div class="sa-nav-row sa-secondary">
        ${mainLinks.slice(6).map(l => `<a href="${l.href}" class="sa-nav-link">${l.label}</a>`).join('')}
        <a href="${bookUrl}" class="sa-nav-link">${bookLabel}</a>
        <a href="${subscribeUrl}" class="sa-nav-link sa-subscribe-link">${subscribeLabel}</a>
        <a href="${langUrl}" class="sa-nav-link sa-lang-link" title="${langLabel}">${langLabel}</a>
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
      ${mainLinks.map(l => `<a href="${l.href}" class="sa-mobile-link">${l.label}</a>`).join('')}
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

    .sa-nav-row { display: flex; flex-wrap: wrap; gap: 6px; justify-content: center; }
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

    /* ── Homepage quick-action pills (flank the nav block; home only) ── */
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
    /* Cards above the nav (Mark, 2026-08-31): the pair is the FIRST thing in
       the strip; the nav drops below them (see .sa-has-quick overrides). */
    .sa-quick-pill {
      display: flex;
      flex-direction: column;
      gap: 7px;
      padding: 16px 22px 16px;
      border-radius: 22px;
      max-width: 260px;
      text-decoration: none;
      cursor: pointer;
      background: linear-gradient(180deg, rgba(9,72,117,.96), rgba(4,33,66,.96));
      border: 2px solid rgba(125,215,255,.55);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      box-shadow: 0 16px 36px rgba(0,0,0,.48), inset 0 1px 0 rgba(255,255,255,.16);
      transition: all .22s ease;
    }
    .sa-quick-title {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      white-space: nowrap;
      color: #ffffff;
      font-size: 19px;
      font-weight: 900;
      letter-spacing: .02em;
      text-shadow: 0 1px 6px rgba(0,0,0,.35);
    }
    .sa-quick-title i { font-size: 22px; color: #5dff9a; filter: drop-shadow(0 0 8px rgba(93,255,154,.35)); }
    .sa-quick-desc {
      color: rgba(222,240,255,.92);
      line-height: 1.35;
      font-size: 14.5px;
      font-weight: 600;
      letter-spacing: .01em;
    }
    .sa-quick-btn {
      align-self: flex-start;
      margin-top: 2px;
      padding: 9px 16px;
      border-radius: 12px;
      background: linear-gradient(180deg, #ffca4f, #ffb703);
      color: #07183f;
      font-size: 13.5px;
      font-weight: 900;
      letter-spacing: .05em;
      white-space: nowrap;
      box-shadow: 0 6px 16px rgba(0,0,0,.32), inset 0 1px 0 rgba(255,255,255,.45);
      transition: all .22s ease;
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
       and the host reserves the extra height. */
    #navbar-container.sa-has-quick .sa-site-nav { top: 188px; }
    .sa-navbar-host.sa-host-quick { padding-top: 312px; }
    /* Mobile: the pair stacks, centered; the nav is a hamburger (top-right)
       so only the host height changes. */
    @media (max-width: 768px) {
      .sa-quick-row { flex-direction: column; gap: 12px; top: 12px; align-items: center; }
      .sa-quick-pill { padding: 12px 18px 12px; gap: 4px; max-width: 250px; }
      .sa-quick-title { font-size: 16px; }
      .sa-quick-title i { font-size: 18px; }
      .sa-quick-desc { font-size: 13px; }
      .sa-quick-btn { font-size: 12px; padding: 7px 13px; }
      .sa-navbar-host.sa-host-quick { padding-top: 300px; }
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
       at 960px and below the hamburger takes over instead of letting the pill wrap into the logo. */
    @media (min-width: 769px) {
      .sa-site-nav { max-width: min(1100px, calc(100vw - 352px)); }
    }
    /* Mark 2026-12-02: "make the still afloat logo bigger and center the navigation bar vertically in the header."
       On wide windows the strip is 144px, the logo 120px tall, and the menu sits in the middle of the strip whatever
       its height. Home keeps its own layout (no corner logo, quick pills above the menu). Below 1180px the larger
       logo would run into the menu, so those widths keep the 90px logo. */
    @media (min-width: 1180px) {
      .sa-navbar-host:not(.sa-host-quick) { padding-top: 144px; }
      .sa-logo-home { top: 12px; }
      .sa-logo-img { height: 120px; }
      #navbar-container:not(.sa-has-quick) .sa-site-nav {
        top: 72px; transform: translate(-50%, -50%);
        max-width: min(1100px, calc(100vw - 440px));
      }
    }
    @media (min-width: 961px) and (max-width: 1079px) {
      .sa-site-nav { padding: 8px 10px; }
      .sa-nav-row { gap: 5px; }
      .sa-nav-link { font-size: 12px; padding: 7px 10px; }
    }
    @media (max-width: 960px) {
      .sa-navbar-host { padding-top: 90px; }
      .sa-site-nav  { display: none; }
      .sa-lang-pill { display: none; }
      .sa-hamburger { display: flex; }
      .sa-logo-img  { height: 60px; }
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

  function injectNav() {
    const container = document.getElementById('navbar-container');
    if (!container) return;
    if (container.parentElement) container.parentElement.classList.add('sa-navbar-host');
    if (isHome) {
      container.classList.add('sa-has-quick');
      if (container.parentElement) container.parentElement.classList.add('sa-host-quick');
    }
    container.innerHTML = navHTML;

    // Active page highlight — normalize both sides so /index.html, /, and '' all match
    function normPath(p) {
      return p.replace(/\/index\.html$/, '/').replace(/\/$/, '') || '/';
    }
    const normCurrent = normPath(path);
    container.querySelectorAll('.sa-nav-link').forEach(a => {
      if (normPath(a.getAttribute('href') || '') === normCurrent) a.classList.add('active');
    });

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
