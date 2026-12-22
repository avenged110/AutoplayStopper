// isolated.js
// Copyright © 2026 avenged110.
// SPDX-License-Identifier: GPL-3.0-only
/*
 * Autoplay Stopper — isolated-world content script.
 *
 * - Decides whether blocking is active for this frame (based on the TOP-level site, so whitelisting a
 *   site also allows the players embedded in it) and tells the page-world engine over a private channel.
 * - Relays recent clicks from a parent frame into child frames (e.g. clicking a "play" placeholder that
 *   loads or reveals an embedded player), with coordinates translated into the child's viewport.
 * - Counts how many media elements were blocked, and reports it only when the popover asks (no
 *   messages, and no service-worker wake-ups, while pages load).
 * - Pauses auto-advancing carousels, preferring the carousel's own pause button.
 * - Powers the "Play Media" / "Pause Media" context-menu item, which finds media under the cursor even
 *   through overlays and closed shadow roots.
 */
(() => {
  "use strict";

  if (window.__autoplayStopperIsolated) return;
  window.__autoplayStopperIsolated = true;

  const SITES = globalThis.APS_SITES;
  // crypto.randomUUID() is unavailable on insecure (http:) pages; getRandomValues works everywhere.
  const token = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");
  const isTop = window === window.top;
  const RELAY_WINDOW_MS = 5000;

  // -------------------------------------------------------------------------------------------
  // Private channel with the page-world engine
  // -------------------------------------------------------------------------------------------
  // Private channel: a detached element both worlds hold a reference to. Its listeners survive
  // document.open() (which wipes listeners on document and window), and the page never sees it.
  const port = document.createElement("span");

  function sendMain(msg) {
    try {
      port.dispatchEvent(new CustomEvent("aps:" + token, { detail: JSON.stringify(msg) }));
    } catch (e) {}
  }

  let mainReady = false;
  const queued = [];
  function sendMainWhenReady(msg) {
    if (mainReady) sendMain(msg);
    else queued.push(msg);
  }

  function announce() {
    // Attach the port just long enough for the hello to bubble to the page-world listener on document,
    // which learns the port from event.target. This only happens before any page script has run.
    const parent = document.documentElement || document;
    try {
      parent.appendChild(port);
      port.dispatchEvent(new CustomEvent("aps-iso-hello", { detail: token, bubbles: true }));
    } catch (e) {
    } finally {
      port.remove();
    }
  }
  function onMainHello() {
    document.removeEventListener("aps-main-hello", onMainHello, true);
    announce();
  }
  port.addEventListener(
    "aps:" + token + ":m",
    (e) => {
      let msg;
      try {
        msg = JSON.parse(e.detail);
      } catch (err) {
        return;
      }
      if (!msg) return;
      if (msg.type === "ready") {
        mainReady = true;
        document.removeEventListener("aps-main-hello", onMainHello, true);
        for (const m of queued.splice(0)) sendMain(m);
      } else if (msg.type === "blocked") {
        addBlocked(+msg.count || 1);
      } else if (msg.type === "carouselStopped") {
        onCarouselStopped(msg);
      }
    },
    false
  );
  document.addEventListener("aps-main-hello", onMainHello, true);
  announce();

  // -------------------------------------------------------------------------------------------
  // Configuration
  // -------------------------------------------------------------------------------------------
  function topLevelHost() {
    if (isTop) {
      if (location.hostname) return location.hostname;
      // about:blank / about:srcdoc popups inherit their opener's origin.
      try {
        return new URL(self.origin).hostname;
      } catch (e) {
        return "";
      }
    }
    try {
      const ao = location.ancestorOrigins;
      if (ao && ao.length) {
        const origin = ao[ao.length - 1];
        if (origin && origin !== "null") return new URL(origin).hostname;
      }
    } catch (e) {}
    try {
      return window.top.location.hostname;
    } catch (e) {}
    try {
      if (document.referrer) return new URL(document.referrer).hostname;
    } catch (e) {}
    return "";
  }

  const host = topLevelHost();
  let lastMode = null;

  function applyState(state) {
    const mode = SITES.isBlockingActive(state, host) ? "block" : "allow";
    if (mode === lastMode) return;
    lastMode = mode;
    sendMainWhenReady({ type: "config", mode });
    if (mode === "block") {
      scheduleClosedScan(document);
      scheduleCarouselScan();
    }
  }

  let relayKey = "";
  // The settings this frame last read. Once loaded, changes are applied straight from the change event,
  // so a settings change doesn't make every frame of every open tab read storage again.
  let settings = null;
  let loadSeq = 0;
  let reading = false;

  function loadState() {
    const seq = ++loadSeq;
    reading = true;
    try {
      chrome.storage.local.get(["whitelist", "tempDisabled", "relayKey"], (state) => {
        if (seq !== loadSeq) return; // a newer read superseded this one
        reading = false;
        if (chrome.runtime.lastError || !state) return applyState(settings || {});
        if (typeof state.relayKey === "string") relayKey = state.relayKey;
        settings = { whitelist: state.whitelist, tempDisabled: state.tempDisabled };
        applyState(settings);
      });
    } catch (e) {
      reading = false;
      applyState(settings || {});
    }
  }
  loadState();

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !(changes.whitelist || changes.tempDisabled || changes.relayKey)) return;
      // Nothing loaded yet, or a read is in flight that this change may have overtaken: read again.
      if (!settings || reading) return void loadState();
      if (changes.relayKey && typeof changes.relayKey.newValue === "string") relayKey = changes.relayKey.newValue;
      if (changes.whitelist) settings.whitelist = changes.whitelist.newValue;
      if (changes.tempDisabled) settings.tempDisabled = changes.tempDisabled.newValue;
      applyState(settings);
    });
  } catch (e) {}

  // -------------------------------------------------------------------------------------------
  // Blocked count (pulled by the popover over a port; nothing is sent unless it's open)
  // -------------------------------------------------------------------------------------------
  let blockedCount = 0;
  let carouselCount = 0;
  let countTimer = 0;
  const countPorts = new Set();

  function postCount(count, carousels) {
    for (const p of countPorts) {
      try {
        p.postMessage({ id: token, count, carousels });
      } catch (e) {
        countPorts.delete(p);
      }
    }
  }
  function countChanged() {
    if (countPorts.size && !countTimer) {
      countTimer = setTimeout(() => {
        countTimer = 0;
        postCount(blockedCount, carouselCount);
      }, 100);
    }
  }
  function addBlocked(n) {
    blockedCount += n;
    countChanged();
  }
  function addCarousel() {
    carouselCount++;
    countChanged();
  }
  try {
    chrome.runtime.onConnect.addListener((p) => {
      if (p.name !== "aps-count" || document.prerendering) return;
      countPorts.add(p);
      p.onDisconnect.addListener(() => countPorts.delete(p));
      try {
        p.postMessage({ id: token, count: blockedCount, carousels: carouselCount });
      } catch (e) {
        countPorts.delete(p);
      }
    });
  } catch (e) {}
  // This document is going away (or into the back/forward cache): take its count off an open popover.
  window.addEventListener("pagehide", () => {
    if (countPorts.size) postCount(0, 0);
  });
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) loadState(); // settings may have changed while the page sat in the back/forward cache
  });

  // -------------------------------------------------------------------------------------------
  // Click relay between frames
  // -------------------------------------------------------------------------------------------
  let lastInput = null; // { pageX, pageY, time } in this frame's page coordinates

  function frameElements() {
    try {
      return document.querySelectorAll("iframe, frame");
    } catch (e) {
      return [];
    }
  }

  /** Point (client coords, this frame) -> coords inside `frame`'s viewport, or null if outside it. */
  function pointInFrame(frame, cx, cy) {
    let r;
    try {
      r = frame.getBoundingClientRect();
    } catch (e) {
      return null;
    }
    if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) return null;
    return { x: cx - r.left - (frame.clientLeft || 0), y: cy - r.top - (frame.clientTop || 0) };
  }

  function relayTo(frame, input) {
    if (!input || !relayKey) return;
    const cx = input.pageX - window.scrollX;
    const cy = input.pageY - window.scrollY;
    const p = pointInFrame(frame, cx, cy);
    if (!p) return;
    try {
      frame.contentWindow.postMessage({ __autoplayStopper: "input", x: p.x, y: p.y, time: input.time, key: relayKey }, "*");
    } catch (e) {}
  }

  function recordInput(pageX, pageY, time, broadcast) {
    lastInput = { pageX, pageY, time };
    if (broadcast) for (const f of frameElements()) relayTo(f, lastInput);
  }

  function onPointer(e) {
    if (!e.isTrusted) return;
    if (e.type === "touchend") {
      const t = e.changedTouches && e.changedTouches[0];
      if (t) recordInput(t.clientX + window.scrollX, t.clientY + window.scrollY, Date.now(), true);
      return;
    }
    if (e.button !== 0) return;
    if (e.type === "click" && e.detail === 0) return; // keyboard-activated click: no real pointer position
    // Only broadcast on the first event of a press to keep relays cheap: the pointerdown, and the mousedown
    // only when it isn't the compatibility twin of that pointerdown (both carry the same timestamp).
    let broadcast = false;
    if (e.type === "pointerdown") {
      broadcast = true;
      lastPointerdownStamp = e.timeStamp;
    } else if (e.type === "mousedown") {
      broadcast = e.timeStamp !== lastPointerdownStamp;
    }
    recordInput(e.clientX + window.scrollX, e.clientY + window.scrollY, Date.now(), broadcast);
  }
  let lastPointerdownStamp = -1;
  for (const type of ["pointerdown", "mousedown", "click", "touchend"]) {
    window.addEventListener(type, onPointer, { capture: true, passive: true });
  }

  window.addEventListener(
    "message",
    (e) => {
      const d = e.data;
      if (!d || typeof d !== "object" || typeof d.__autoplayStopper !== "string") return;
      const kind = d.__autoplayStopper;

      if (kind === "request") {
        // A child frame just loaded and asks whether the user recently clicked where it now sits.
        e.stopImmediatePropagation();
        if (!lastInput || Date.now() - lastInput.time > RELAY_WINDOW_MS) return;
        for (const f of frameElements()) {
          let w = null;
          try {
            w = f.contentWindow;
          } catch (err) {}
          if (w && w === e.source) relayTo(f, lastInput);
        }
        return;
      }

      if (kind === "input" && e.source === window.parent && window !== window.parent) {
        e.stopImmediatePropagation();
        if (!relayKey || d.key !== relayKey) return; // forged by a page, not relayed by Autoplay Stopper
        const x = +d.x;
        const y = +d.y;
        const time = +d.time;
        if (!(x === x && y === y && time === time)) return;
        if (Date.now() - time > RELAY_WINDOW_MS) return;
        const pageX = x + window.scrollX;
        const pageY = y + window.scrollY;
        sendMainWhenReady({ type: "input", pageX, pageY, time });
        recordInput(pageX, pageY, time, true); // pass it on to our own children, if any sit there
      }
    },
    true
  );

  if (!isTop) {
    try {
      window.parent.postMessage({ __autoplayStopper: "request" }, "*");
    } catch (e) {}
  }

  // -------------------------------------------------------------------------------------------
  // Closed declarative shadow roots
  // -------------------------------------------------------------------------------------------
  // Shadow roots written directly in HTML (<template shadowrootmode="closed">) never pass through
  // attachShadow, so the page-world engine can't see into them. Only this world can (chrome.dom).
  // Media found there has its autoplay attribute removed and is paused if it plays without a click on it.
  const closedRoots = new WeakSet();
  const releasedClosed = new WeakSet();
  const closedMedia = new WeakSet();

  function clickedOn(el) {
    if (!lastInput || Date.now() - lastInput.time > RELAY_WINDOW_MS) return false;
    const x = lastInput.pageX - window.scrollX;
    const y = lastInput.pageY - window.scrollY;
    for (let n = el, i = 0; n && i < 3; i++) {
      const r = n.getBoundingClientRect();
      if (r.width * r.height > 250000 && n !== el) break;
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
      n = n.parentElement || (n.getRootNode() && n.getRootNode().host) || null;
    }
    return false;
  }

  /** The browser's own controls hide their clicks from us; same test as the page-world engine's. */
  function startedByNativeControls(m) {
    const ua = navigator.userActivation;
    return !!(ua && ua.isActive && (m.controls || m.matches(":fullscreen")) && m.matches("video:hover,audio:hover,:focus-within"));
  }

  function guardClosedMedia(m) {
    if (lastMode !== "block" || releasedClosed.has(m)) return;
    if (m.hasAttribute("autoplay")) {
      if (clickedOn(m)) return void releasedClosed.add(m);
      m.removeAttribute("autoplay");
      addBlocked(1);
    }
    if (!m.paused) {
      if (startedByNativeControls(m) || clickedOn(m)) return void releasedClosed.add(m);
      HTMLMediaElement.prototype.pause.call(m);
    }
  }

  function onClosedPlay(e) {
    if (!e.isTrusted || !(e.target instanceof HTMLMediaElement)) return;
    guardClosedMedia(e.target);
  }

  // Only these elements (plus autonomous custom elements, whose names contain "-") can host a shadow root
  // (DOM Standard, "valid shadow host name"); skipping the rest avoids an extension-API call per element.
  const SHADOW_HOSTS = new Set([
    "article", "aside", "blockquote", "body", "div", "footer", "h1", "h2", "h3", "h4", "h5", "h6",
    "header", "main", "nav", "p", "section", "span",
  ]);

  function scanForClosedRoots(root) {
    let walker;
    try {
      walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    } catch (e) {
      return;
    }
    for (let n = walker.currentNode, budget = 50000; n && budget > 0; n = walker.nextNode(), budget--) {
      if (n.nodeType !== 1) continue;
      const ln = n.localName;
      if (!SHADOW_HOSTS.has(ln) && ln.indexOf("-") < 0) continue;
      let sr = null;
      try {
        sr = chrome.dom.openOrClosedShadowRoot(n);
      } catch (e) {}
      if (!sr) continue;
      if (sr.mode === "closed" && !closedRoots.has(sr)) {
        closedRoots.add(sr);
        sr.addEventListener("play", onClosedPlay, true);
        new MutationObserver((records) => {
          for (const r of records) for (const a of r.addedNodes) if (a.nodeType === 1) scheduleClosedScan(a);
          scanMedia(sr);
        }).observe(sr, { childList: true, subtree: true, attributes: true, attributeFilter: ["autoplay"] });
      }
      if (sr.mode === "closed") scanMedia(sr);
      scanForClosedRoots(sr);
    }
  }

  function scanMedia(root) {
    for (const m of root.querySelectorAll("video, audio")) {
      if (!closedMedia.has(m)) {
        closedMedia.add(m);
        // The page-world engine saw the visitor start this one (event name: a per-frame secret).
        m.addEventListener("aps:" + token + ":r", () => releasedClosed.add(m));
      }
      guardClosedMedia(m);
    }
  }

  let pendingScan = new Set();
  let scanTimer = 0;
  let fullScanCost = 0; // ms the last whole-document pass took
  function scheduleClosedScan(node) {
    if (pendingScan.has(document) && scanTimer) return; // a whole-document pass is already coming
    pendingScan.add(node);
    if (scanTimer) return;
    let delay = 30;
    if (document.readyState === "loading") {
      // While the parser runs, the whole document is re-scanned repeatedly. Space those passes out by
      // at least 20x their own cost (capped at 2 s) so that on very large pages they never take more than
      // ~5% of the main thread; on ordinary pages a pass takes well under 7 ms and the delay stays 150 ms.
      delay = Math.max(150, Math.min(2000, fullScanCost * 20));
    }
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      const whole = pendingScan.has(document);
      const nodes = whole ? [document] : pendingScan;
      pendingScan = new Set();
      if (lastMode !== "block") return;
      const t0 = performance.now();
      for (const n of nodes) if (n === document || n.isConnected) scanForClosedRoots(n);
      if (whole) fullScanCost = performance.now() - t0;
    }, delay);
  }

  // One whole-document pass once parsing ends. (No second pass at "load": after DOMContentLoaded the
  // parser is done, so declarative roots can only arrive in inserted nodes, which the observer below
  // already scans.)
  document.addEventListener("DOMContentLoaded", () => scheduleClosedScan(document), { once: true });
  // Content added later (e.g. setHTMLUnsafe with a declarative closed root): scan just the new subtrees.
  try {
    new MutationObserver((records) => {
      if (lastMode !== "block") return;
      // While the parser is still running, one throttled whole-document pass is far cheaper than
      // scanning every inserted node.
      if (document.readyState === "loading") return void scheduleClosedScan(document);
      for (const r of records) for (const a of r.addedNodes) if (a.nodeType === 1) scheduleClosedScan(a);
    }).observe(document, { childList: true, subtree: true });
  } catch (e) {}

  // -------------------------------------------------------------------------------------------
  // Auto-advancing carousels
  // -------------------------------------------------------------------------------------------
  // 1. The carousel's own pause button (accessibility guidelines require one, and most carousels have
  //    one, sometimes unlabeled). Rather than touching the page's timers or code, this presses it once,
  //    the same as a visitor would, so the carousel stays in a state the site itself supports and the
  //    visitor can resume it with the site's own play button.
  // 2. Only when a carousel has no pause or play control at all: if it's built on a carousel library
  //    with a public "stop autoplay" call (Swiper, Slick, Flickity), the page-world engine makes that
  //    call. The visitor can still change slides by hand.
  // Anything that doesn't clearly look like a carousel is left alone: when in doubt, this does nothing.
  // Scripted timers, CSS animations and unknown libraries are never touched, so a site can't break.
  const CAROUSEL_SCAN_MIN_MS = 1000; // between scans while the page is new...
  const CAROUSEL_SCAN_SLOW_MS = 3000; // ...and once it has been open a while
  const CAROUSEL_SLOW_AFTER_MS = 20000;
  const VERIFY_PRESS_MS = 600;
  // A press before the site's scripts are ready does nothing: try again later. Odd, so that a toggle that
  // pauses without changing its look at all (and so seems to do nothing) still ends up paused.
  const PRESS_MAX_TRIES = 3;
  // A pause/play label: the word alone ("Pause"), or followed only by what it pauses ("Pause carousel",
  // "Stop slide rotation"); never longer phrases that merely start with it ("Stop by our store").
  const PAUSE_WORD = /^(pause|stop)\b/i;
  const PLAY_WORD = /^(play|resume|start)\b/i;
  const LABEL_TAIL = /^((the|all|automatic|auto|auto-?play(ing)?|carousel|slides?|slideshow|slider|banners?|rotation|rotating|animations?|promotions?|offers?|hero|gallery|deals?|scrolling|cycling|marquee)\s*)*$/i;
  const MEDIA_WORDS = /\b(video|audio|music|sound|song|track|media|podcast|radio|stream|live|movie|clip|trailer|gif)s?\b/i;
  const CAROUSEL_WORDS = /carousel|slide|swiper|splide|slick|glide|flickity|rotat|banner|marquee|cycle/i;
  // An unlabeled toggle that names itself in its class or id ("play-pause-toggle", "carousel__pause").
  const PAUSE_CLASS = /(^|[\s_-])(play-?pause|pause-?play|pause)([\s_-]|$)/i;
  // ...and state classes that say it's already paused.
  const PAUSED_CLASS = /(^|[\s_-])(is-?)?(paused|toggled|stopped)([\s_-]|$)/i;
  const CANDIDATES = 'button, [role="button"], input[type="button"]';
  // Carousel libraries whose initialized root the page-world engine knows how to stop.
  const LIBRARY_ROOTS = ".swiper-initialized, .swiper-container-initialized, .slick-initialized, .flickity-enabled";
  const LIBRARY_MAX_TRIES = 4; // autoplay may start a little after the library initializes
  const handledButtons = new WeakSet();
  const handledCarousels = new WeakSet();
  const handledKeys = new Set(); // by description too, so a carousel the site re-renders isn't toggled twice
  const actedOn = []; // carousels paused or stopped, so the two routes never act on the same one
  const gaveUp = []; // carousels whose pause button never took effect: the library route may stop them
  const releasedCarousels = new WeakSet(); // the visitor pressed play/pause there themselves
  const releasedKeys = new Set(); // ...also by description, in case the site re-renders the carousel
  const pendingLibrary = new Map(); // request id -> carousel root, awaiting the engine's answer
  const libraryTries = new WeakMap();
  const pressTries = new Map(); // carousel description -> presses so far
  let libraryReqs = 0;
  const startedAt = Date.now();

  function labelOf(el) {
    let s = el.getAttribute("aria-label") || el.getAttribute("title") || "";
    if (!s && el.localName === "input") s = el.value || "";
    if (!s) {
      const t = el.textContent || "";
      if (t.length <= 60) s = t;
    }
    if (!s) {
      const ref = el.getAttribute("aria-labelledby");
      const lab = ref && document.getElementById(ref.split(/\s+/)[0]);
      if (lab) s = lab.textContent || "";
    }
    return s.replace(/\s+/g, " ").trim();
  }

  /** "pause": a control that pauses (now), "play": one that plays/resumes, or "" for neither. */
  function controlKind(el) {
    const label = labelOf(el);
    if (label) {
      if (label.length > 60 || MEDIA_WORDS.test(label)) return "";
      const m = PAUSE_WORD.exec(label) || PLAY_WORD.exec(label);
      if (!m || !LABEL_TAIL.test(label.slice(m[0].length).trim())) return "";
      return PAUSE_WORD.test(label) ? "pause" : "play";
    }
    const ci = String(el.getAttribute("class") || "") + " " + (el.id || "");
    if (!PAUSE_CLASS.test(ci) || MEDIA_WORDS.test(ci)) return "";
    return PAUSED_CLASS.test(ci) ? "play" : "pause";
  }

  function describe(el) {
    let s = "";
    for (const a of ["aria-roledescription", "aria-label", "id", "class", "data-testid"]) {
      const v = el.getAttribute(a);
      if (v) s += " " + v;
    }
    return s;
  }

  /** The carousel a pause/play button belongs to, or null if it can't be told apart from other controls. */
  function carouselOf(btn) {
    let n = btn.parentElement;
    let found = null;
    for (let i = 0; n && i < 10 && n !== document.body; i++, n = n.parentElement) {
      if (CAROUSEL_WORDS.test(describe(n))) {
        found = n;
        // Prefer the region that holds the slides, not just the control strip: keep climbing to it.
        if (n.getAttribute("role") === "region" || /carousel/i.test(n.getAttribute("aria-roledescription") || "")) break;
      }
    }
    if (!found && CAROUSEL_WORDS.test(labelOf(btn))) {
      // The button names itself ("Pause carousel"): take a close ancestor that holds more than controls.
      n = btn.parentElement;
      for (let i = 0; n && i < 6 && n !== document.body; i++, n = n.parentElement) found = n;
    }
    return found;
  }

  function carouselKey(c) {
    return location.pathname + "|" + (c.getAttribute("aria-label") || "") + "|" + (c.id || "") + "|" + (c.getAttribute("data-testid") || "") + "|" + String(c.getAttribute("class") || "").split(/\s+/)[0];
  }

  function isReleased(c) {
    return releasedCarousels.has(c) || releasedKeys.has(carouselKey(c));
  }

  /** Already paused or stopped by us: this element, one inside it, or one around it. */
  function actedNear(c) {
    if (handledCarousels.has(c)) return true;
    for (let i = actedOn.length - 1; i >= 0; i--) {
      const a = actedOn[i];
      if (!a.isConnected) {
        actedOn.splice(i, 1);
        continue;
      }
      if (a.contains(c) || c.contains(a)) return true;
    }
    return false;
  }

  function hasMedia(c) {
    try {
      return !!c.querySelector("video, audio, iframe");
    } catch (e) {
      return true;
    }
  }

  function rendered(el) {
    return el.getClientRects().length > 0;
  }

  /** Pressing it does nothing but run the page's click handlers (no form submit, no navigation). */
  function safeToPress(b) {
    if (b.disabled || b.getAttribute("aria-disabled") === "true" || !rendered(b)) return false;
    if (b.localName === "button" && b.form && (b.getAttribute("type") || "submit").toLowerCase() === "submit") return false;
    if (b.localName === "input" && b.form) return false;
    const link = b.closest("a[href]");
    if (link && !/^\s*(#|javascript:)/i.test(link.getAttribute("href"))) return false;
    return true;
  }

  function markActed(c) {
    handledCarousels.add(c);
    handledKeys.add(carouselKey(c));
    actedOn.push(c);
  }

  function pressPauseButtons() {
    let buttons;
    try {
      buttons = document.querySelectorAll(CANDIDATES);
    } catch (e) {
      return;
    }
    for (let i = 0; i < buttons.length && i < 5000; i++) {
      const b = buttons[i];
      if (handledButtons.has(b) || controlKind(b) !== "pause") continue;
      // aria-pressed="true" on a "Pause" toggle means it's already paused.
      if (b.getAttribute("aria-pressed") === "true" || !safeToPress(b)) continue;
      const c = carouselOf(b);
      if (!c || actedNear(c) || handledKeys.has(carouselKey(c)) || isReleased(c) || hasMedia(c)) continue;
      // Only a single visible pause control in the carousel: several mean they belong to something else.
      let pauses = 0;
      for (const o of c.querySelectorAll(CANDIDATES)) if (controlKind(o) === "pause" && rendered(o) && ++pauses > 1) break;
      if (pauses !== 1) continue;
      handledButtons.add(b);
      markActed(c);
      press(b, c);
    }
  }

  /** Press the pause button, then check the press took effect: a site that's still starting up may not
   *  be listening yet, and a press then does nothing (the button doesn't change at all). */
  function press(b, c) {
    const unlabeled = !labelOf(b);
    let changed = false;
    let mo = null;
    try {
      mo = new MutationObserver(() => (changed = true));
      mo.observe(b, { attributes: true, childList: true, subtree: true, characterData: true });
    } catch (e) {}
    try {
      b.click();
    } catch (e) {}
    setTimeout(() => {
      try {
        if (mo) mo.disconnect();
        const kind = b.isConnected ? controlKind(b) : "";
        if (unlabeled && b.isConnected && kind !== "play" && b.getAttribute("aria-pressed") !== "true") {
          // An unlabeled toggle doesn't say which state it's in. It doesn't show "paused" now, so the
          // carousel wasn't rotating (or the guess was wrong): press it again to put it back as it was,
          // and leave this carousel alone from now on.
          if (changed && safeToPress(b)) b.click();
          else if (!changed) retryLater(b, c);
          return;
        }
        if (b.isConnected) {
          if (changed || kind === "play") addCarousel();
          else retryLater(b, c);
          return;
        }
        // The site replaced the button (it re-rendered as its scripts started): ask the carousel's current
        // controls whether it's paused now.
        if (c.isConnected) {
          for (const o of c.querySelectorAll(CANDIDATES)) {
            const k = controlKind(o);
            if (k === "play") return void addCarousel();
            if (k === "pause") break;
          }
        }
        retryLater(b, c);
      } catch (e) {}
    }, VERIFY_PRESS_MS);
  }

  function retryLater(b, c) {
    const key = carouselKey(c);
    const tries = (pressTries.get(key) || 0) + 1;
    pressTries.set(key, tries);
    if (tries >= PRESS_MAX_TRIES) {
      // The button route is done with this carousel. Fall back to its library's stop call, if it has one.
      const i = actedOn.indexOf(c);
      if (i >= 0) actedOn.splice(i, 1);
      gaveUp.push(c);
      setTimeout(scheduleCarouselScan, 200);
      return;
    }
    handledButtons.delete(b);
    handledCarousels.delete(c);
    handledKeys.delete(carouselKey(c));
    const i = actedOn.indexOf(c);
    if (i >= 0) actedOn.splice(i, 1);
    setTimeout(scheduleCarouselScan, 1500);
  }

  /** Whether a pause/play control sits in or near this carousel root (then the button route owns it). */
  function hasOwnControl(root) {
    let n = root;
    for (let i = 0; n && i < 4 && n !== document.body; i++, n = n.parentElement) {
      if (isReleased(n)) return true;
      for (const b of n.querySelectorAll(CANDIDATES)) if (controlKind(b)) return true;
    }
    return false;
  }

  function stopLibraryCarousels() {
    // The page-world engine isn't there in frames governed by a same-origin parent: don't ask.
    if (!mainReady) return;
    let roots;
    try {
      roots = document.querySelectorAll(LIBRARY_ROOTS);
    } catch (e) {
      return;
    }
    for (let i = 0; i < roots.length && i < 200; i++) {
      const r = roots[i];
      if (pendingLibrary.size > 50) break;
      if ((libraryTries.get(r) || 0) >= LIBRARY_MAX_TRIES || !rendered(r)) continue;
      // Normally only carousels without a pause/play control of their own; also one whose button never worked.
      if (!afterGivingUp(r) && (actedNear(r) || hasOwnControl(r))) continue;
      libraryTries.set(r, (libraryTries.get(r) || 0) + 1);
      // Elements are shared between worlds, but properties set by page scripts (where the library keeps
      // its instance) aren't: the engine finds the element by a one-off attribute and removes it at once.
      const id = token.slice(0, 8) + "-" + ++libraryReqs;
      try {
        r.setAttribute("data-aps-carousel", id);
      } catch (e) {
        continue;
      }
      pendingLibrary.set(id, r);
      sendMain({ type: "carousel", id });
      // The engine answers synchronously; clean up in case it didn't.
      if (pendingLibrary.has(id)) onCarouselStopped({ id, stopped: false });
    }
  }

  function afterGivingUp(r) {
    for (let i = gaveUp.length - 1; i >= 0; i--) {
      const g = gaveUp[i];
      if (!g.isConnected) {
        gaveUp.splice(i, 1);
        continue;
      }
      if (g.contains(r) || r.contains(g)) return true;
    }
    return false;
  }

  function onCarouselStopped(msg) {
    const r = pendingLibrary.get(msg.id);
    if (!r) return;
    pendingLibrary.delete(msg.id);
    if (r.getAttribute("data-aps-carousel") === msg.id) r.removeAttribute("data-aps-carousel");
    if (msg.stopped === true) {
      markActed(r);
      addCarousel();
    } else if ((libraryTries.get(r) || 0) < LIBRARY_MAX_TRIES) {
      setTimeout(scheduleCarouselScan, 2000); // not autoplaying yet: look again a little later
    }
  }

  function pauseCarousels() {
    if (lastMode !== "block") return;
    pressPauseButtons();
    stopLibraryCarousels();
  }

  let carouselTimer = 0;
  let lastCarouselScan = 0;
  function scheduleCarouselScan() {
    if (carouselTimer || lastMode !== "block") return;
    const gap = Date.now() - startedAt > CAROUSEL_SLOW_AFTER_MS ? CAROUSEL_SCAN_SLOW_MS : CAROUSEL_SCAN_MIN_MS;
    const wait = Math.max(200, lastCarouselScan + gap - Date.now());
    carouselTimer = setTimeout(() => {
      carouselTimer = 0;
      lastCarouselScan = Date.now();
      try {
        pauseCarousels();
      } catch (e) {}
    }, wait);
  }

  // The visitor pressing a carousel's play or pause button themselves hands that carousel back to them.
  window.addEventListener(
    "click",
    (e) => {
      if (!e.isTrusted) return;
      const path = e.composedPath ? e.composedPath() : [];
      for (const n of path) {
        if (!(n instanceof Element) || !n.matches(CANDIDATES)) continue;
        if (!controlKind(n)) break;
        const c = carouselOf(n);
        if (c) {
          releasedCarousels.add(c);
          releasedKeys.add(carouselKey(c));
        }
        break;
      }
    },
    true
  );

  document.addEventListener("DOMContentLoaded", scheduleCarouselScan, { once: true });
  // Libraries often initialize (or start autoplay) a little after load: look again a few times.
  window.addEventListener(
    "load",
    () => {
      scheduleCarouselScan();
      setTimeout(scheduleCarouselScan, 2500);
      setTimeout(scheduleCarouselScan, 6000);
    },
    { once: true }
  );
  try {
    new MutationObserver(scheduleCarouselScan).observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-label", "hidden"],
    });
  } catch (e) {}

  // -------------------------------------------------------------------------------------------
  // Context menu: Play / Pause the media under the cursor
  // -------------------------------------------------------------------------------------------
  function shadowRootOf(el) {
    // Most elements under the pointer (links, images, list items, …) can't host a shadow root at all;
    // skip the extension-API call for them.
    const ln = el.localName;
    if (!ln || (!SHADOW_HOSTS.has(ln) && ln.indexOf("-") < 0)) return null;
    try {
      return (chrome.dom && chrome.dom.openOrClosedShadowRoot(el)) || el.shadowRoot || null;
    } catch (e) {
      return el.shadowRoot || null;
    }
  }

  function inRect(x, y, el) {
    const b = el.getBoundingClientRect();
    return b.width > 0 && b.height > 0 && x >= b.left && x <= b.right && y >= b.top && y <= b.bottom;
  }

  function isMediaEl(el) {
    return el instanceof HTMLMediaElement;
  }

  function matchDeep(el, x, y, depth) {
    if (isMediaEl(el)) return el;
    const root = shadowRootOf(el);
    if (!root || depth > 8) return null;
    let hits = [];
    try {
      hits = root.elementsFromPoint(x, y);
    } catch (e) {}
    for (const n of hits) {
      if (n === el) continue;
      if (n.getRootNode() !== root) continue;
      const m = matchDeep(n, x, y, depth + 1);
      if (m) return m;
    }
    for (const v of root.querySelectorAll("video, audio")) if (inRect(x, y, v)) return v;
    return null;
  }

  function findMediaAt(x, y) {
    let hits = [];
    try {
      hits = document.elementsFromPoint(x, y);
    } catch (e) {}
    for (const n of hits) {
      const m = matchDeep(n, x, y, 0);
      if (m) return m;
    }
    // A live collection: cached by the engine, so this doesn't re-walk the document on every call.
    for (const v of document.getElementsByTagName("video")) if (inRect(x, y, v)) return v;
    return null;
  }

  let contextMedia = null;
  let lastMenuState = null;

  function reportMenuState(state) {
    if (state === lastMenuState) return;
    lastMenuState = state;
    try {
      chrome.runtime.sendMessage({ type: "menu", state }, () => void chrome.runtime.lastError);
    } catch (e) {}
  }

  function menuStateFor(m) {
    return m ? (m.paused ? "play" : "pause") : "none";
  }

  // Chromium builds the context menu as soon as the button goes down (immediately on macOS), so the
  // menu item is kept current while the pointer moves, and refreshed once more on right-button down.
  let moveTimer = 0;
  let lastMove = null;
  window.addEventListener(
    "mousemove",
    (e) => {
      if (!e.isTrusted) return;
      lastMove = [e.clientX, e.clientY];
      if (moveTimer) return;
      moveTimer = setTimeout(() => {
        moveTimer = 0;
        if (lastMove) reportMenuState(menuStateFor(findMediaAt(lastMove[0], lastMove[1])));
      }, 120);
    },
    { capture: true, passive: true }
  );
  document.addEventListener(
    "mouseout",
    (e) => {
      if (!e.relatedTarget) lastMenuState = null; // pointer left this frame; re-report on return
    },
    { capture: true, passive: true }
  );
  window.addEventListener(
    "mousedown",
    (e) => {
      if (!e.isTrusted || e.button !== 2) return;
      contextMedia = findMediaAt(e.clientX, e.clientY);
      reportMenuState(menuStateFor(contextMedia));
      if (contextMedia && (e.ctrlKey || e.altKey)) {
        // Like the original: holding Ctrl/Alt bypasses sites that replace the context menu.
        window.addEventListener("contextmenu", (ev) => ev.stopImmediatePropagation(), { capture: true, once: true });
      }
    },
    true
  );

  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || msg.type !== "toggleMedia") return;
      const m = contextMedia;
      if (!m || !m.isConnected) return;
      if (m.paused) {
        // Tell the engine the user chose to play this element (counts as a click on it), then play.
        const r = m.getBoundingClientRect();
        sendMain({
          type: "input",
          pageX: r.left + r.width / 2 + window.scrollX,
          pageY: r.top + r.height / 2 + window.scrollY,
          time: Date.now(),
        });
        try {
          const p = HTMLMediaElement.prototype.play.call(m);
          if (p && p.catch) p.catch(() => {});
        } catch (e) {}
      } else {
        HTMLMediaElement.prototype.pause.call(m);
      }
      lastMenuState = null;
      sendResponse(true);
    });
  } catch (e) {}
})();
