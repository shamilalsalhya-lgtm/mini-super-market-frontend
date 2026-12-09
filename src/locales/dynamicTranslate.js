// Auto-translation for dynamic (database) content.
// Storefront GET responses are translated into the selected app language,
// cached in memory + localStorage so each text is translated only once.
import { useEffect, useState } from 'react';
import { getAppLanguage } from './index';

// Object keys whose string values are human-readable content
const TRANSLATABLE_KEYS = new Set([
  'name',
  'title',
  'description',
  'message',
  'content',
  'subtitle',
  'tagline',
  'tagBadge',
  'categoryName',
  'subcategoryName',
  'brandName',
  'category',
]);

// Storefront endpoints whose responses get translated
const TRANSLATABLE_ENDPOINTS =
  /^\/(products|categories|subcategories|brands|offers|shops|units|variants|notifications|user\/cart|user\/orders)(\/|\?|$)/;

const CACHE_PREFIX = 'dyn_tr_v1_';
const MAX_BATCH_CHARS = 1500;
const CONCURRENCY = 2;

const memoryCache = {}; // { [lang]: { [text]: translated } }
const inflight = {}; // { [lang + '|' + text]: Promise }
const saveTimers = {};

const getCache = (lang) => {
  if (!memoryCache[lang]) {
    try {
      memoryCache[lang] = JSON.parse(localStorage.getItem(CACHE_PREFIX + lang) || '{}') || {};
    } catch (_) {
      memoryCache[lang] = {};
    }
  }
  return memoryCache[lang];
};

const persistCache = (lang) => {
  clearTimeout(saveTimers[lang]);
  saveTimers[lang] = setTimeout(() => {
    try {
      localStorage.setItem(CACHE_PREFIX + lang, JSON.stringify(getCache(lang)));
    } catch (_) {
      // Storage full: drop the persisted copy, keep the in-memory one
      try { localStorage.removeItem(CACHE_PREFIX + lang); } catch (__) {}
    }
  }, 400);
};

const shouldTranslate = (value) =>
  typeof value === 'string' &&
  value.trim().length > 1 &&
  /[A-Za-z]/.test(value) &&
  !/^(https?:|data:|\/)/i.test(value.trim()) &&
  !/^[0-9a-f]{24}$/i.test(value.trim());

export const isAdminContext = () => {
  if (typeof window === 'undefined') return false;
  const path = window.location.pathname.toLowerCase();
  const hash = (window.location.hash || '').toLowerCase();
  return path.startsWith('/admin') || path.startsWith('/master-admin') || path.startsWith('/login') || hash.includes('admin');
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Optional official Google Cloud Translation key (recommended for production).
// Without it, the free public endpoint is used (may be rate-limited).
const OFFICIAL_KEY = import.meta.env?.VITE_GOOGLE_TRANSLATE_KEY;

const fetchWithRetry = async (doFetch, attempts = 4) => {
  for (let i = 0; i < attempts; i += 1) {
    const res = await doFetch();
    if (res.ok) return res;
    if (res.status !== 429 && res.status < 500) throw new Error(`Translate failed (${res.status})`);
    await sleep(700 * 2 ** i); // back off on rate limit / server errors
  }
  throw new Error('Translate failed (rate limited)');
};

const callTranslateApi = async (text, lang) => {
  if (OFFICIAL_KEY) {
    const res = await fetchWithRetry(() =>
      fetch(`https://translation.googleapis.com/language/translate/v2?key=${OFFICIAL_KEY}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: text, source: 'en', target: lang, format: 'text' }),
      })
    );
    const json = await res.json();
    return json?.data?.translations?.[0]?.translatedText || '';
  }
  const url =
    'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&dt=t' +
    `&tl=${encodeURIComponent(lang)}&q=${encodeURIComponent(text)}`;
  const res = await fetchWithRetry(() => fetch(url));
  const json = await res.json();
  return (json?.[0] || []).map((seg) => seg?.[0] || '').join('');
};

// Translate several single-line texts in one request (joined by newlines)
const translateBatch = async (texts, lang) => {
  const cache = getCache(lang);
  try {
    const joined = await callTranslateApi(texts.join('\n'), lang);
    const parts = joined.split('\n');
    if (parts.length === texts.length) {
      texts.forEach((t, i) => { cache[t] = parts[i].trim() || t; });
      return;
    }
  } catch (_) {
    // fall through to one-by-one
  }
  await Promise.all(
    texts.map(async (t) => {
      try {
        cache[t] = (await callTranslateApi(t, lang)).trim() || t;
      } catch (_) {
        /* leave untranslated; retried next time */
      }
    })
  );
};

/** Translate a list of strings; resolves when all are in the cache. */
export const translateStrings = async (texts, lang = getAppLanguage()) => {
  if (!lang || lang === 'en') return;
  const cache = getCache(lang);
  const missing = [...new Set(texts.filter((t) => shouldTranslate(t) && cache[t] === undefined))];

  const waits = [];
  const todo = [];
  missing.forEach((t) => {
    const key = `${lang}|${t}`;
    if (inflight[key]) waits.push(inflight[key]);
    else todo.push(t);
  });

  // Multi-line texts go alone; single-line texts are grouped into batches
  const batches = [];
  let current = [];
  let size = 0;
  todo.forEach((t) => {
    if (t.includes('\n') || t.length > MAX_BATCH_CHARS) {
      batches.push([t]);
      return;
    }
    if (size + t.length > MAX_BATCH_CHARS && current.length) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(t);
    size += t.length + 1;
  });
  if (current.length) batches.push(current);

  const runOne = (batch) =>
    batch.length === 1 && batch[0].includes('\n')
      ? callTranslateApi(batch[0], lang).then((r) => { cache[batch[0]] = r.trim() || batch[0]; }).catch(() => {})
      : translateBatch(batch, lang);

  const queue = batches.map((batch) => {
    let release;
    const p = new Promise((r) => { release = r; });
    batch.forEach((t) => { inflight[`${lang}|${t}`] = p; });
    return { batch, release };
  });

  const worker = async () => {
    while (queue.length) {
      const { batch, release } = queue.shift();
      await runOne(batch);
      batch.forEach((t) => { delete inflight[`${lang}|${t}`]; });
      release();
    }
  };
  await Promise.all([...Array(Math.min(CONCURRENCY, queue.length))].map(worker).concat(waits));
  persistCache(lang);
};

/** Returns a cached translation synchronously (or the original). */
export const translateCached = (text, lang = getAppLanguage()) => {
  if (!lang || lang === 'en' || !shouldTranslate(text)) return text;
  return getCache(lang)[text] ?? text;
};

const collectStrings = (node, out, depth = 0) => {
  if (!node || typeof node !== 'object' || depth > 8) return;
  if (Array.isArray(node)) {
    node.forEach((n) => collectStrings(n, out, depth + 1));
    return;
  }
  Object.entries(node).forEach(([key, value]) => {
    if (TRANSLATABLE_KEYS.has(key) && shouldTranslate(value)) out.push(value);
    else if (value && typeof value === 'object') collectStrings(value, out, depth + 1);
  });
};

const applyTranslations = (node, lang, depth = 0) => {
  if (!node || typeof node !== 'object' || depth > 8) return node;
  if (Array.isArray(node)) return node.map((n) => applyTranslations(n, lang, depth + 1));
  const result = {};
  let orig = null;
  Object.entries(node).forEach(([key, value]) => {
    if (TRANSLATABLE_KEYS.has(key) && shouldTranslate(value)) {
      const translated = translateCached(value, lang);
      if (translated !== value) {
        orig = orig || {};
        orig[key] = value;
      }
      result[key] = translated;
    } else if (value && typeof value === 'object') {
      result[key] = applyTranslations(value, lang, depth + 1);
    } else {
      result[key] = value;
    }
  });
  // Keep original (English) values so they are never written back to the server
  if (orig) result.__orig = { ...(node.__orig || {}), ...orig };
  return result;
};

/** Deep-translate the readable fields of any API payload. */
export const translateData = async (data, lang = getAppLanguage()) => {
  if (!lang || lang === 'en' || !data || typeof data !== 'object') return data;
  const strings = [];
  collectStrings(data, strings);
  if (!strings.length) return data;
  await translateStrings(strings, lang);
  return applyTranslations(data, lang);
};

/** Used by the API client: translate storefront GET responses. */
export const maybeTranslateResponse = async (endpoint, data) => {
  try {
    const lang = getAppLanguage();
    if (lang === 'en' || isAdminContext() || !TRANSLATABLE_ENDPOINTS.test(endpoint)) return data;
    return await translateData(data, lang);
  } catch (_) {
    return data; // never break the page because of translation
  }
};

/** Original (untranslated) value of a field, for anything sent back to the server. */
export const originalValue = (obj, key) => obj?.__orig?.[key] ?? obj?.[key];

/** Current app language; re-renders when the user switches language. */
export const useAppLanguage = () => {
  const [lang, setLang] = useState(getAppLanguage);
  useEffect(() => {
    const onChange = (e) => setLang(e.detail || getAppLanguage());
    window.addEventListener('app_language_changed', onChange);
    return () => window.removeEventListener('app_language_changed', onChange);
  }, []);
  return lang;
};

/** Translate a single dynamic string in a component (e.g. tagline from settings). */
export const useTranslatedText = (text) => {
  const lang = useAppLanguage();
  const [value, setValue] = useState(() => translateCached(text, lang));
  useEffect(() => {
    let active = true;
    setValue(translateCached(text, lang));
    if (lang !== 'en' && shouldTranslate(text) && !isAdminContext()) {
      translateStrings([text], lang).then(() => {
        if (active) setValue(translateCached(text, lang));
      });
    }
    return () => { active = false; };
  }, [text, lang]);
  return value;
};

// ---------------------------------------------------------------------------
// Page-level translator: translates every visible English text on the
// storefront (hard-coded labels, headings, buttons, placeholders, tooltips).
// ---------------------------------------------------------------------------
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'CODE', 'PRE']);
const DOM_ATTRS = ['placeholder', 'title', 'aria-label', 'alt'];
const textState = new WeakMap(); // text node -> { src, applied }
const attrState = new WeakMap(); // element -> { [attr]: { src, applied } }

const isDomTranslatable = (value) =>
  shouldTranslate(value) && !/^\S+@\S+\.\S+$/.test(value.trim()) && !/^www\./i.test(value.trim());

const isSkipped = (el) =>
  !el || SKIP_TAGS.has(el.tagName) || el.isContentEditable || !!el.closest?.('[translate="no"], .notranslate');

const splitSpace = (value) => {
  const m = value.match(/^(\s*)([\s\S]*?)(\s*)$/);
  return { lead: m[1], core: m[2], trail: m[3] };
};

const ATTR_SELECTOR = DOM_ATTRS.map((a) => `[${a}]`).join(',');
const PENDING_ATTR = 'data-i18n-pending';

const pushTextTarget = (node, targets) => {
  if (isSkipped(node.parentElement)) return;
  const rec = textState.get(node);
  const current = node.nodeValue;
  // If React changed the text since we translated it, the new text is the source
  const src = rec && current === rec.applied ? rec.src : current;
  targets.push({ kind: 'text', node, src, current });
};

const pushAttrTargets = (el, targets) => {
  if (isSkipped(el)) return;
  const recs = attrState.get(el) || {};
  DOM_ATTRS.forEach((attr) => {
    if (!el.hasAttribute(attr)) return;
    const current = el.getAttribute(attr);
    const rec = recs[attr];
    const src = rec && current === rec.applied ? rec.src : current;
    targets.push({ kind: 'attr', el, attr, src, current });
  });
};

// Collect translatable text nodes + attributes inside `start` (element or text node)
const collectDomTargets = (start, targets = []) => {
  if (!start) return targets;
  if (start.nodeType === 3) {
    pushTextTarget(start, targets);
    return targets;
  }
  if (start.nodeType !== 1) return targets;
  const walker = document.createTreeWalker(start, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) pushTextTarget(n, targets);
  if (start.matches?.(ATTR_SELECTOR)) pushAttrTargets(start, targets);
  start.querySelectorAll(ATTR_SELECTOR).forEach((el) => pushAttrTargets(el, targets));
  return targets;
};

const applyDomTargets = (targets, lang) => {
  targets.forEach((tg) => {
    const { lead, core, trail } = splitSpace(tg.src || '');
    const next = lang === 'en' || !isDomTranslatable(core) ? tg.src : lead + translateCached(core, lang) + trail;
    if (tg.kind === 'text') {
      if (tg.node.nodeValue !== tg.current) return; // changed meanwhile; next pass handles it
      if (next !== tg.current) tg.node.nodeValue = next;
      if (next !== tg.src) textState.set(tg.node, { src: tg.src, applied: next });
      else textState.delete(tg.node);
    } else {
      if (tg.el.getAttribute(tg.attr) !== tg.current) return;
      if (next !== tg.current) tg.el.setAttribute(tg.attr, next);
      const recs = attrState.get(tg.el) || {};
      if (next !== tg.src) recs[tg.attr] = { src: tg.src, applied: next };
      else delete recs[tg.attr];
      attrState.set(tg.el, recs);
    }
  });
};

const ensurePendingStyle = () => {
  if (document.getElementById('i18n-pending-style')) return;
  const style = document.createElement('style');
  style.id = 'i18n-pending-style';
  // Text waiting for its translation stays invisible (no English flash)
  style.textContent = `[${PENDING_ATTR}]{visibility:hidden !important;}`;
  document.head.appendChild(style);
};

/**
 * Keep the whole page translated into `lang` until the returned stop() is called.
 * - Cached translations are applied synchronously (before the browser paints).
 * - Text not translated yet is hidden until its translation arrives.
 * With lang 'en' it restores the original English text once.
 */
export const startDomTranslation = (lang, root = typeof document !== 'undefined' ? document.body : null) => {
  if (!root || isAdminContext()) return () => {};
  ensurePendingStyle();
  let stopped = false;
  let observer = null;

  const process = (starts) => {
    if (stopped || isAdminContext()) return;
    const targets = [];
    starts.forEach((start) => collectDomTargets(start, targets));
    if (!targets.length) return;

    applyDomTargets(targets, lang); // instant: everything already cached
    if (lang === 'en') return;

    const cache = getCache(lang);
    const missing = [];
    const hidden = new Set();
    targets.forEach((tg) => {
      const { core } = splitSpace(tg.src || '');
      if (isDomTranslatable(core) && cache[core] === undefined) {
        missing.push(core);
        if (tg.kind === 'text' && tg.node.parentElement) hidden.add(tg.node.parentElement);
      }
    });
    if (!missing.length) return;

    hidden.forEach((el) => el.setAttribute(PENDING_ATTR, ''));
    const reveal = () => hidden.forEach((el) => el.removeAttribute(PENDING_ATTR));
    // Safety: never keep text hidden for long if the translation service is slow
    const safety = setTimeout(reveal, 3500);
    translateStrings(missing, lang).finally(() => {
      clearTimeout(safety);
      if (!stopped) applyDomTargets(targets, lang);
      reveal();
    });
  };

  process([root]);

  if (lang !== 'en') {
    // Runs as a microtask right after React updates the DOM, before paint
    observer = new MutationObserver((records) => {
      const starts = [];
      records.forEach((r) => {
        if (r.type === 'childList') r.addedNodes.forEach((n) => starts.push(n));
        else starts.push(r.target);
      });
      process(starts);
    });
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: DOM_ATTRS,
    });
  }

  return () => {
    stopped = true;
    observer?.disconnect();
    root.querySelectorAll(`[${PENDING_ATTR}]`).forEach((el) => el.removeAttribute(PENDING_ATTR));
  };
};
