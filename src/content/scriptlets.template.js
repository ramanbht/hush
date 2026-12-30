/*
 * Hush scriptlets. Runs in the page's own JavaScript world at document_start,
 * before any page script, and only on sites that have scriptlet rules.
 *
 * Scriptlets neutralize ad and anti-adblock code that network blocking cannot
 * reach, for example ads described inside a first-party JSON response
 * (YouTube) or a script that checks whether an ad loaded. Names and argument
 * conventions follow uBlock Origin so its filter lists can be used directly.
 *
 * The build tool replaces the DATA marker below with the compiled rules.
 */
(function () {
  'use strict';
  const DATA = /*__HUSH_SCRIPTLET_DATA__*/null;
  if (!DATA || typeof location === 'undefined' || !location.hostname) return;

  // Capture natives before any page script can replace them.
  const win = window;
  const ObjectDefine = Object.defineProperty;
  const ObjectGetDesc = Object.getOwnPropertyDescriptor;
  const ObjectKeys = Object.keys;
  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const ReflectApply = Reflect.apply;
  const JSONParse = JSON.parse;
  const JSONStringify = JSON.stringify;
  const NativeProxy = Proxy;
  const NativeRegExp = RegExp;
  const NativeResponse = win.Response;
  const NativeHeaders = win.Headers;
  const NativeURL = URL;
  const nativeSetTimeout = win.setTimeout.bind(win);
  const isArray = Array.isArray;
  const nativeStructuredClone = win.structuredClone;
  const RegExpTest = Function.prototype.call.bind(RegExp.prototype.test);
  const nativeAddEventListener = win.EventTarget.prototype.addEventListener;
  const nativeRemoveEventListener = win.EventTarget.prototype.removeEventListener;

  // ---------------------------------------------------- which rules apply
  const calls = new Map();
  const except = new Set();
  for (let h = location.hostname; ;) {
    if (hasOwn(DATA.hosts, h)) for (const c of DATA.hosts[h]) calls.set(JSONStringify(c), c);
    if (hasOwn(DATA.except, h)) for (const s of DATA.except[h]) except.add(s);
    const dot = h.indexOf('.');
    if (dot === -1) break;
    h = h.slice(dot + 1);
  }
  if (!calls.size || except.has('*')) return;

  // ------------------------------------------------------------- helpers
  const MAGIC = 'hush-' + Math.random().toString(36).slice(2);
  let errorsHooked = false;
  function abortError() {
    if (!errorsHooked) {
      errorsHooked = true;
      // Keep our deliberate aborts out of the console and the page's error handlers.
      win.addEventListener('error', (e) => {
        if (e && typeof e.message === 'string' && e.message.includes(MAGIC)) {
          e.preventDefault();
          e.stopImmediatePropagation();
        }
      }, true);
    }
    return new ReferenceError(MAGIC);
  }

  // uBO pattern syntax: "/regex/flags" or a literal substring. "" matches all.
  function toRegExp(pattern, defaultFlags) {
    pattern = pattern === undefined ? '' : String(pattern);
    const m = /^\/(.+)\/([dgimsuy]*)$/.exec(pattern);
    try {
      if (m) return new NativeRegExp(m[1], m[2] || defaultFlags || '');
      return new NativeRegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), defaultFlags || '');
    } catch (e) {
      return null;
    }
  }
  // Same, with a leading "!" meaning "does not match".
  function matcher(raw) {
    raw = raw === undefined ? '' : String(raw);
    let not = false;
    if (raw.startsWith('!')) { not = true; raw = raw.slice(1); }
    let re = toRegExp(raw);
    // .test() with a global/sticky regex is stateful; drop those flags.
    if (re && (re.global || re.sticky)) re = new NativeRegExp(re.source, re.flags.replace(/[gy]/g, ''));
    return (s) => (re ? re.test(s) !== not : false);
  }
  function safeString(v) {
    try { return String(v); } catch (e) { return ''; }
  }
  function namedArgs(rest) {
    const out = {};
    for (let i = 0; i + 1 < rest.length; i += 2) out[rest[i]] = rest[i + 1];
    return out;
  }

  // Walks "a.b.c" from `root`, waiting (via accessors) for missing parents to
  // be assigned, then calls onLeaf(owner, "c").
  function trapChain(owner, chain, onLeaf) {
    const dot = chain.indexOf('.');
    if (dot === -1) { onLeaf(owner, chain); return; }
    const prop = chain.slice(0, dot);
    const rest = chain.slice(dot + 1);
    let value;
    try { value = owner[prop]; } catch (e) { return; }
    if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
      trapChain(value, rest, onLeaf);
      return;
    }
    const desc = ObjectGetDesc(owner, prop);
    if (desc && desc.configurable === false) return;
    // Several rules may wait on the same parent (a.x, a.y): chain to any
    // accessor an earlier rule installed instead of replacing it.
    const prevGet = desc && desc.get;
    const prevSet = desc && desc.set;
    try {
      ObjectDefine(owner, prop, {
        configurable: true,
        enumerable: true,
        get() { return prevGet ? ReflectApply(prevGet, this, []) : value; },
        set(v) {
          if (prevSet) ReflectApply(prevSet, this, [v]);
          value = v;
          if (v !== null && (typeof v === 'object' || typeof v === 'function')) trapChain(v, rest, onLeaf);
        },
      });
    } catch (e) { /* frozen */ }
  }

  function defineLeaf(owner, prop, make) {
    const desc = ObjectGetDesc(owner, prop);
    if (desc && desc.configurable === false) return;
    try { ObjectDefine(owner, prop, Object.assign({ configurable: true, enumerable: true }, make(desc))); } catch (e) { /* ignore */ }
  }

  // --------------------------------------------------- property scriptlets
  function abortOnPropertyRead(chain) {
    if (!chain) return;
    trapChain(win, chain, (owner, prop) => defineLeaf(owner, prop, () => ({
      get() { throw abortError(); },
      set() { /* swallow */ },
    })));
  }

  function abortOnPropertyWrite(chain) {
    if (!chain) return;
    trapChain(win, chain, (owner, prop) => defineLeaf(owner, prop, (desc) => {
      const value = desc && !desc.get ? desc.value : undefined;
      return { get() { return value; }, set() { throw abortError(); } };
    }));
  }

  const NO_VALUE = {};
  function constantValue(raw) {
    switch (raw) {
      case 'undefined': return undefined;
      case 'null': return null;
      case 'false': return false;
      case 'true': return true;
      case 'noopFunc': return function () {};
      case 'trueFunc': return function () { return true; };
      case 'falseFunc': return function () { return false; };
      case 'throwFunc': return function () { throw abortError(); };
      case 'emptyObj': case '{}': return {};
      case 'emptyArr': case '[]': return [];
      case "''": case 'emptyStr': case '': return '';
      case 'yes': case 'no': case 'on': case 'off': case 'ok': return raw;
      default:
        if (/^-?\d+$/.test(raw) && Math.abs(parseInt(raw, 10)) <= 0x7fff) return parseInt(raw, 10);
        return NO_VALUE;
    }
  }

  function setConstant(chain, raw) {
    if (!chain) return;
    const value = constantValue(raw === undefined ? '' : String(raw));
    if (value === NO_VALUE) return;
    trapChain(win, chain, (owner, prop) => defineLeaf(owner, prop, () => ({
      get() { return value; },
      set() { /* page writes are ignored */ },
    })));
  }

  function abortCurrentScript(chain, needle, context) {
    if (!chain) return;
    const matches = matcher(needle);
    const ctx = context ? toRegExp(context) : null;
    trapChain(win, chain, (owner, prop) => defineLeaf(owner, prop, (desc) => {
      let value = desc && !desc.get ? desc.value : undefined;
      const getter = desc && desc.get;
      const setter = desc && desc.set;
      const check = () => {
        const e = document.currentScript;
        if (!(e instanceof HTMLScriptElement)) return;
        if (ctx && !ctx.test(e.src)) return;
        const text = e.src ? e.src : e.textContent;
        if (!needle || matches(text)) throw abortError();
      };
      return {
        get() { check(); return getter ? ReflectApply(getter, this, []) : value; },
        set(v) { check(); if (setter) ReflectApply(setter, this, [v]); else value = v; },
      };
    }));
  }

  // ------------------------------------------------------- call defusers
  function noSetTimeoutIf(needle, delay) {
    needle = needle === undefined ? '' : String(needle);
    delay = delay === undefined ? '' : String(delay);
    if (needle === '' && delay === '') return;
    const matches = matcher(needle);
    let delayNot = false;
    if (delay.startsWith('!')) { delayNot = true; delay = delay.slice(1); }
    const want = delay === '' ? null : parseInt(delay, 10);
    win.setTimeout = new NativeProxy(win.setTimeout, {
      apply(target, thisArg, args) {
        const delayOk = want === null || Number.isNaN(want) || ((Number(args[1]) === want) !== delayNot);
        if (delayOk && matches(safeString(args[0]))) args = [function () {}, args[1]];
        return ReflectApply(target, thisArg, args);
      },
    });
  }

  function addEventListenerDefuser(type, pattern) {
    if (!type && !pattern) return;
    const typeOk = matcher(type);
    const handlerOk = matcher(pattern);
    const proto = win.EventTarget.prototype;
    proto.addEventListener = new NativeProxy(proto.addEventListener, {
      apply(target, thisArg, args) {
        const handler = args[1];
        const text = typeof handler === 'function' ? safeString(handler)
          : handler && typeof handler.handleEvent === 'function' ? safeString(handler.handleEvent) : safeString(handler);
        if (typeOk(safeString(args[0])) && handlerOk(text)) return undefined;
        return ReflectApply(target, thisArg, args);
      },
    });
  }

  function noWindowOpenIf(pattern) {
    const matches = matcher(pattern);
    win.open = new NativeProxy(win.open, {
      apply(target, thisArg, args) {
        if (matches(args[0] === undefined ? '' : safeString(args[0]))) return null;
        return ReflectApply(target, thisArg, args);
      },
    });
  }

  // ---------------------------------------------------------- JSON pruning
  // Paths are dot-separated. "[]" iterates every element or property;
  // "[-]" removes the elements whose subtree contains the rest of the path.
  function parsePaths(raw) {
    return String(raw || '').split(/ +/).filter(Boolean).map((p) => p.split('.'));
  }
  function keysOf(obj) {
    return isArray(obj) ? obj.map((_, i) => i) : ObjectKeys(obj);
  }
  function hasPath(obj, segs, i) {
    if (i === segs.length) return true;
    if (obj === null || typeof obj !== 'object') return false;
    const seg = segs[i];
    if (seg === '[]' || seg === '[-]') return keysOf(obj).some((k) => hasPath(obj[k], segs, i + 1));
    return hasOwn(obj, seg) && hasPath(obj[seg], segs, i + 1);
  }
  function prunePath(obj, segs, i) {
    if (obj === null || typeof obj !== 'object') return false;
    const seg = segs[i];
    const last = i === segs.length - 1;
    if (seg === '[-]') {
      let removed = false;
      if (isArray(obj)) {
        for (let k = obj.length - 1; k >= 0; k--) {
          if (hasPath(obj[k], segs, i + 1)) { obj.splice(k, 1); removed = true; }
        }
      } else {
        for (const k of ObjectKeys(obj)) if (hasPath(obj[k], segs, i + 1)) { delete obj[k]; removed = true; }
      }
      return removed;
    }
    if (seg === '[]') {
      if (last) {
        const n = keysOf(obj).length;
        if (isArray(obj)) obj.length = 0; else for (const k of ObjectKeys(obj)) delete obj[k];
        return n > 0;
      }
      let removed = false;
      for (const k of keysOf(obj)) if (prunePath(obj[k], segs, i + 1)) removed = true;
      return removed;
    }
    if (!hasOwn(obj, seg)) return false;
    if (last) { delete obj[seg]; return true; }
    return prunePath(obj[seg], segs, i + 1);
  }
  function makePruner(rawPrune, rawNeedles) {
    const prunes = parsePaths(rawPrune);
    const needles = parsePaths(rawNeedles);
    if (!prunes.length) return null;
    return (obj) => {
      if (obj === null || typeof obj !== 'object') return false;
      if (needles.length && !needles.every((n) => hasPath(obj, n, 0))) return false;
      let pruned = false;
      for (const p of prunes) if (prunePath(obj, p, 0)) pruned = true;
      return pruned;
    };
  }

  function jsonPrune(rawPrune, rawNeedles) {
    const prune = makePruner(rawPrune, rawNeedles);
    if (!prune) return;
    JSON.parse = new NativeProxy(JSON.parse, {
      apply(target, thisArg, args) {
        const out = ReflectApply(target, thisArg, args);
        try { prune(out); } catch (e) { /* never break parsing */ }
        return out;
      },
    });
    const proto = NativeResponse.prototype;
    proto.json = new NativeProxy(proto.json, {
      apply(target, thisArg, args) {
        return ReflectApply(target, thisArg, args).then((out) => {
          try { prune(out); } catch (e) { /* ignore */ }
          return out;
        });
      },
    });
  }

  // ------------------------------------------- uBlock Origin compatibility
  // Ported from uBlock Origin (https://github.com/gorhill/uBlock), GPL-3.0,
  // src/js/resources/proxy-apply.js and safe-self.js. Hush aims to behave
  // exactly like uBlock at the JavaScript level: uBlock's filter authors design
  // their fixes against uBlock's own hooks, so any way Hush differs (a visible
  // wrapper, a different toString) is a way a site can tell it apart that
  // those fixes do not cover.

  // Wraps the function at a property chain such as "JSON.stringify" in a
  // Proxy, and makes Function.prototype.toString report the native function
  // for it, so the wrapper reads as "function stringify() { [native code] }".
  let proxyState = null;
  function proxyApply(target, handler) {
    let context = globalThis;
    let prop = target;
    for (;;) {
      const pos = prop.indexOf('.');
      if (pos === -1) break;
      context = context[prop.slice(0, pos)];
      if (context instanceof Object === false) return;
      prop = prop.slice(pos + 1);
    }
    const fn = context[prop];
    if (typeof fn !== 'function') return;
    if (proxyState === null) {
      proxyState = { isCtor: new Map(), proxies: new WeakMap(), nativeToString: Function.prototype.toString };
      const proxiedToString = new NativeProxy(Function.prototype.toString, {
        apply(target, thisArg) {
          let proxied = thisArg;
          for (;;) {
            const original = proxyState.proxies.get(proxied);
            if (original === undefined) break;
            proxied = original;
          }
          return proxyState.nativeToString.call(proxied);
        },
      });
      proxyState.proxies.set(proxiedToString, proxyState.nativeToString);
      Function.prototype.toString = proxiedToString;
    }
    if (proxyState.isCtor.has(target) === false) {
      proxyState.isCtor.set(target, fn.prototype?.constructor === fn);
    }
    const details = {
      apply(target, thisArg, args) {
        return handler({
          callFn: target, thisArg, callArgs: args,
          reflect() { return ReflectApply(this.callFn, this.thisArg, this.callArgs); },
        });
      },
    };
    if (proxyState.isCtor.get(target)) {
      details.construct = function (target, args) {
        return handler({
          callFn: target, callArgs: args,
          reflect() { return Reflect.construct(this.callFn, this.callArgs); },
        });
      };
    }
    const proxied = new NativeProxy(fn, details);
    proxyState.proxies.set(proxied, fn);
    context[prop] = proxied;
  }

  // uBlock's pattern rules: "" matches everything, "/re/flags" is a regex,
  // anything else is literal; verbatim anchors a literal to the whole string.
  function uboPatternToRegex(pattern, flags, verbatim = false) {
    if (pattern === '') return /^/;
    const match = /^\/(.+)\/([gimsu]*)$/.exec(pattern);
    if (match === null) {
      const reStr = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new NativeRegExp(verbatim ? `^${reStr}$` : reStr, flags);
    }
    try { return new NativeRegExp(match[1], match[2] || undefined); } catch (e) { /* invalid */ }
    return /^/;
  }

  // "key, value" pairs after the positional arguments; all-digit values are numbers.
  function uboParseVarargs(varargs) {
    const out = {};
    for (let i = 0; i + 1 < varargs.length; i += 2) {
      const raw = varargs[i + 1];
      out[varargs[i]] = /^\d+$/.test(raw) ? parseInt(raw, 10) : raw;
    }
    return out;
  }

  // Runs fn once the document reaches a readyState milestone.
  function runAt(fn, when) {
    const rank = (state) => {
      const targets = { loading: 1, asap: 1, interactive: 2, end: 2, 2: 2, complete: 3, idle: 3, 3: 3 };
      return hasOwn(targets, `${state}`) ? targets[`${state}`] : 0;
    };
    const target = rank(when);
    if (rank(document.readyState) >= target) { fn(); return; }
    const args = ['readystatechange', function onChange() {
      if (rank(document.readyState) < target) return;
      fn();
      nativeRemoveEventListener.apply(document, args);
    }, { capture: true }];
    nativeAddEventListener.apply(document, args);
  }

  function randomToken() {
    return String.fromCharCode(Date.now() % 26 + 97)
      + Math.floor(Math.random() * 982451653 + 982451653).toString(36);
  }

  // ------------------------------------------------- fetch / XHR hooking
  const PROP_KEYS = new Set(['url', 'method', 'body', 'mode', 'credentials', 'cache', 'redirect', 'referrer', 'referrerPolicy', 'integrity', 'keepalive', 'headers']);
  // "propsToMatch": space-separated "key:pattern" pairs; a bare pattern matches the URL.
  function propsMatcher(raw) {
    raw = raw === undefined ? '' : String(raw).trim();
    if (!raw) return () => true;
    const conds = [];
    for (const tok of raw.split(/\s+/)) {
      const colon = tok.indexOf(':');
      const key = colon > 0 ? tok.slice(0, colon) : '';
      if (PROP_KEYS.has(key)) conds.push([key, matcher(tok.slice(colon + 1))]);
      else conds.push(['url', matcher(tok)]);
    }
    return (d) => conds.every(([k, m]) => m(safeString(d[k] === undefined ? '' : d[k])));
  }
  function absoluteURL(u) {
    try { return new NativeURL(safeString(u), location.href).href; } catch (e) { return safeString(u); }
  }
  function fetchDetails(args) {
    const input = args[0];
    const init = args[1] || {};
    const d = { url: '', method: 'GET' };
    try {
      if (input instanceof win.Request) {
        for (const k of PROP_KEYS) if (k !== 'body' && k !== 'headers') d[k] = input[k];
      } else {
        d.url = input;
      }
      for (const k of PROP_KEYS) if (init[k] !== undefined) d[k] = init[k];
    } catch (e) { /* odd input */ }
    d.url = absoluteURL(d.url);
    d.method = safeString(d.method || 'GET').toUpperCase();
    return d;
  }
  function rebuildResponse(original, body) {
    const headers = new NativeHeaders(original.headers);
    headers.delete('content-length');
    const r = new NativeResponse(body, { status: original.status, statusText: original.statusText, headers });
    try {
      Object.defineProperties(r, {
        url: { value: original.url }, type: { value: original.type },
        redirected: { value: original.redirected }, ok: { value: original.ok },
      });
    } catch (e) { /* ignore */ }
    return r;
  }
  // transform(text) returns new text, or null to leave the response alone.
  function hookFetchText(shouldHandle, transform) {
    proxyApply('fetch', (context) => {
      const args = context.callArgs;
      const pending = context.reflect();
      let d;
      try { d = fetchDetails(args); } catch (e) { return pending; }
      if (!shouldHandle(d)) return pending;
      return pending.then((response) => response.clone().text().then((text) => {
        const out = transform(text);
        return out === null ? response : rebuildResponse(response, out);
      }).catch(() => response));
    });
  }

  function hookXhrText(shouldHandle, transform) {
    const Base = win.XMLHttpRequest;
    const xhrState = new WeakMap(); // per hook: hooks stack as nested subclasses
    // Anonymous, assigned straight onto window, exactly as uBlock does it.
    win.XMLHttpRequest = class extends Base {
      open(method, url, ...rest) {
        xhrState.set(this, { d: { method: safeString(method).toUpperCase(), url: absoluteURL(url) }, out: undefined });
        return super.open(method, url, ...rest);
      }
      get response() {
        const raw = super.response;
        const s = xhrState.get(this);
        if (!s || this.readyState !== 4 || !shouldHandle(s.d)) return raw;
        if (s.out === undefined) s.out = rewrite(this.responseType, raw);
        return s.out === null ? raw : s.out.value;
      }
      get responseText() {
        const raw = super.responseText;
        const s = xhrState.get(this);
        if (!s || this.readyState !== 4 || !shouldHandle(s.d)) return raw;
        if (s.out === undefined) s.out = rewrite(this.responseType, super.response);
        return s.out === null ? raw : s.out.text;
      }
    };
    function rewrite(type, raw) {
      try {
        if (type === '' || type === 'text') {
          const text = transform(raw);
          return text === null ? null : { value: text, text };
        }
        if (type === 'json' && raw !== null) {
          const text = transform(JSONStringify(raw));
          return text === null ? null : { value: JSONParse(text), text };
        }
      } catch (e) { /* leave untouched */ }
      return null;
    }
  }

  function jsonTextPruner(rawPrune, rawNeedles) {
    const prune = makePruner(rawPrune, rawNeedles);
    if (!prune) return null;
    return (text) => {
      let obj;
      try { obj = JSONParse(text); } catch (e) { return null; }
      return prune(obj) ? JSONStringify(obj) : null;
    };
  }

  function jsonPruneFetchResponse(rawPrune, rawNeedles, ...rest) {
    const t = jsonTextPruner(rawPrune, rawNeedles);
    if (t) hookFetchText(propsMatcher(namedArgs(rest).propsToMatch), t);
  }

  function jsonPruneXhrResponse(rawPrune, rawNeedles, ...rest) {
    const t = jsonTextPruner(rawPrune, rawNeedles);
    if (t) hookXhrText(propsMatcher(namedArgs(rest).propsToMatch), t);
  }

  function textReplacer(pattern, replacement) {
    if (!pattern) return null;
    const re = toRegExp(pattern, 'gms');
    if (!re) return null;
    const rep = replacement === undefined ? '' : String(replacement);
    return (text) => {
      const out = text.replace(re, rep);
      return out === text ? null : out;
    };
  }

  function trustedReplaceFetchResponse(pattern, replacement, props) {
    const t = textReplacer(pattern, replacement);
    if (t) hookFetchText(propsMatcher(props), t);
  }

  function trustedReplaceXhrResponse(pattern, replacement, props) {
    const t = textReplacer(pattern, replacement);
    if (t) hookXhrText(propsMatcher(props), t);
  }

  function noFetchIf(props, body) {
    if (!props) return;
    const matches = propsMatcher(props);
    const text = body === 'emptyObj' ? '{}' : body === 'emptyArr' ? '[]' : '';
    proxyApply('fetch', (context) => {
      let d;
      try { d = fetchDetails(context.callArgs); } catch (e) { return context.reflect(); }
      if (!matches(d)) return context.reflect();
      const r = new NativeResponse(text, { status: 200, statusText: 'OK' });
      try { ObjectDefine(r, 'url', { value: d.url }); } catch (e) { /* ignore */ }
      return Promise.resolve(r);
    });
  }

  function noXhrIf(props) {
    if (!props) return;
    const matches = propsMatcher(props);
    const Base = win.XMLHttpRequest;
    const blocked = new WeakMap();
    win.XMLHttpRequest = class extends Base {
      open(method, url, ...rest) {
        blocked.set(this, { d: { method: safeString(method).toUpperCase(), url: absoluteURL(url) }, on: false });
        return super.open(method, url, ...rest);
      }
      send(body) {
        const s = blocked.get(this);
        if (!s || !matches(s.d)) return super.send(body);
        s.on = true;
        nativeSetTimeout(() => {
          for (const type of ['readystatechange', 'load', 'loadend']) this.dispatchEvent(new Event(type));
        }, 1);
      }
      get readyState() { const s = blocked.get(this); return s && s.on ? 4 : super.readyState; }
      get status() { const s = blocked.get(this); return s && s.on ? 200 : super.status; }
      get statusText() { const s = blocked.get(this); return s && s.on ? 'OK' : super.statusText; }
      get response() { const s = blocked.get(this); return s && s.on ? (this.responseType === 'json' ? null : '') : super.response; }
      get responseText() { const s = blocked.get(this); return s && s.on ? '' : super.responseText; }
      get responseURL() { const s = blocked.get(this); return s && s.on ? s.d.url : super.responseURL; }
    };
  }

  // ------------------------------------------------------------ DOM edits
  function removeAttr(rawAttrs, selector, behavior) {
    const attrs = String(rawAttrs || '').split(/\s*\|\s*/).filter(Boolean);
    if (!attrs.length) return;
    behavior = String(behavior || '');
    let sel;
    try { sel = selector || attrs.map((a) => `[${CSS.escape(a)}]`).join(','); document.createDocumentFragment().querySelector(sel); }
    catch (e) { return; }
    let queued = false;
    const run = () => {
      queued = false;
      try { for (const el of document.querySelectorAll(sel)) for (const a of attrs) el.removeAttribute(a); } catch (e) { /* ignore */ }
    };
    const queue = () => { if (!queued) { queued = true; nativeSetTimeout(run, 0); } };
    const start = () => {
      run();
      const obs = new MutationObserver(queue);
      obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: attrs });
      if (!/stay/.test(behavior)) win.addEventListener('load', () => nativeSetTimeout(() => obs.disconnect(), 1000), { once: true });
    };
    if (document.readyState === 'loading' && !/asap/.test(behavior)) document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  }

  // ---------------------------------------------- uBlock JSON query editing
  // The JSONPath class below is uBlock Origin's own query engine, copied
  // unchanged from src/js/jsonpath.js at gorhill/uBlock@f123c705ad5d (GPL-3.0).
  // Its rules ("jsonq") are written against this exact implementation, so it
  // is lifted verbatim rather than re-implemented.
  class JSONPath {
      static create(query) {
          const jsonp = new JSONPath();
          jsonp.compile(query);
          return jsonp;
      }
      static toJSON(obj, stringifier, ...args) {
          return (stringifier || JSON.stringify)(obj, ...args)
              .replace(/\//g, '\\/');
      }
      static keys = Object.keys;
      static entries = Object.entries;
      static hasOwn = Object.hasOwn;
      static Regex = RegExp;
      get value() {
          return this.#compiled && this.#compiled.rval;
      }
      set value(v) {
          if ( this.#compiled === undefined ) { return; }
          this.#compiled.rval = v;
      }
      get valid() {
          return this.#compiled !== undefined;
      }
      compile(query) {
          this.#compiled = undefined;
          this.v2 = query.startsWith('v2:');
          if ( this.v2 ) { query = query.slice(3); }
          const r = this.#compile(query, 0);
          if ( r === undefined ) { return; }
          if ( r.i !== query.length ) {
              let val;
              if ( query.startsWith('=', r.i) ) {
                  const match = this.#reRval.exec(query.slice(r.i));
                  if ( match ) {
                      r.modify = match[1];
                      val = match[2];
                  } else {
                      val = query.slice(r.i+1);
                  }
              } else if ( query.startsWith('+=', r.i) ) {
                  r.modify = '+';
                  val = query.slice(r.i+2);
              }
              try { r.rval = JSON.parse(val); }
              catch { return; }
          }
          r.v2 = this.v2;
          this.#compiled = r;
      }
      evaluate(root) {
          if ( this.valid === false ) { return []; }
          this.#root = { '$': root };
          const paths = this.#evaluate(this.#compiled.steps, []);
          this.#root = null;
          return paths;
      }
      apply(root) {
          if ( this.valid === false ) { return; }
          const { rval } = this.#compiled;
          this.#root = { '$': root };
          const paths = this.#evaluate(this.#compiled.steps, []);
          let i = paths.length
          if ( i === 0 ) { this.#root = null; return; }
          while ( i-- ) {
              const { obj, key } = this.#resolvePath(paths[i]);
              if ( obj === undefined ) { continue; }
              if ( rval !== undefined ) {
                  this.#modifyVal(obj, key);
              } else if ( Array.isArray(obj) && typeof key === 'number' ) {
                  obj.splice(key, 1);
              } else {
                  delete obj[key];
              }
          }
          const result = this.#root['$'] ?? null;
          this.#root = null;
          return result;
      }
      dump() {
          return JSON.stringify(this.#compiled);
      }
      toJSON(obj, ...args) {
          return JSONPath.toJSON(obj, null, ...args)
      }
      get [Symbol.toStringTag]() {
          return 'JSONPath';
      }
      #UNDEFINED = 0;
      #ROOT = 1;
      #CURRENT = 2;
      #CHILDREN = 3;
      #DESCENDANTS = 4;
      #QUANTIFIER = 5;
      #reUnquotedIdentifier = /^[A-Za-z_][\w]*|^\*/;
      #reExpr = /^\s*([!=^$*]=|[<>]=?)\s*(.+?)\]/;
      #reIndice = /^-?\d+/;
      #reRval = /^=([a-z]+)\((.+)\)$/;
      #reQuantifier = /^\{(\d+|\d+,\d+|\d+,|,\d+)\};\$/;
      #root;
      #compiled;
      #compile(query, i) {
          if ( query.length === 0 ) { return; }
          const steps = [];
          let c = query.charCodeAt(i);
          if ( c === 0x24 /* $ */ ) {
              steps.push({ mv: this.#ROOT });
              i += 1;
          } else if ( c === 0x40 /* @ */ ) {
              steps.push({ mv: this.#CURRENT });
              i += 1;
          } else {
              steps.push({ mv: i === 0 ? this.#ROOT : this.#CURRENT });
          }
          let mv = this.#UNDEFINED;
          for (;;) {
              if ( i === query.length ) { break; }
              c = query.charCodeAt(i);
              if ( c === 0x20 /* whitespace */ ) {
                  i += 1;
                  continue;
              }
              // Dot accessor syntax
              if ( c === 0x2E /* . */ ) {
                  if ( mv !== this.#UNDEFINED ) { return; }
                  if ( query.startsWith('..', i) ) {
                      mv = this.#DESCENDANTS;
                      i += 2;
                  } else {
                      mv = this.#CHILDREN;
                      i += 1;
                  }
                  continue;
              }
              if ( c === 0x3B /* ; */ ) {
                  if ( query.startsWith(';$', i) === false ) { return; }
                  steps.push(
                      { mv: this.#QUANTIFIER, min: 1, max: 1e6 },
                      { mv: this.#ROOT }
                  );
                  i += 2;
                  mv = this.#UNDEFINED;
                  continue;
              }
              if ( c === 0x7B /* { */ ) {
                  const match = this.#reQuantifier.exec(query.slice(i));
                  if ( match === null ) { return; }
                  const comma = match[1].indexOf(',');
                  let min, max;
                  if ( comma === -1 ) {
                      min = max = parseInt(match[1]);
                  } else {
                      min = parseInt(match[1].slice(0, comma)) || 0;
                      max = parseInt(match[1].slice(comma+1)) || 1e6;
                  }
                  steps.push(
                      { mv: this.#QUANTIFIER, min, max },
                      { mv: this.#ROOT }
                  );
                  i += match[0].length;
                  mv = this.#UNDEFINED;
                  continue;
              }
              if ( c !== 0x5B /* [ */ ) {
                  if ( mv === this.#UNDEFINED ) {
                      const step = steps.at(-1);
                      if ( step === undefined ) { return; }
                      const j = this.#compileExpr(query, step, i);
                      if ( j ) { i = j; }
                      break;
                  }
                  const r = this.#consumeUnquotedIdentifier(query, i);
                  if  ( r === undefined ) { return; }
                  steps.push({ mv, k: r.s });
                  i = r.i;
                  mv = this.#UNDEFINED;
                  continue;
              }
              // Bracket accessor syntax
              if ( mv === this.#CHILDREN ) { return; }
              if ( query.startsWith('[?', i) ) {
                  const not = query.charCodeAt(i+2) === 0x21 /* ! */ ? 1 : 0;
                  const j = i + 2 + not;
                  const r = this.#compile(query, j);
                  if ( r === undefined ) { return; }
                  if ( query.startsWith(']', r.i) === false ) { return; }
                  if ( not ) { r.steps.at(-1).not = true; }
                  steps.push({ mv: mv || this.#CHILDREN, steps: r.steps });
                  i = r.i + 1;
                  mv = this.#UNDEFINED;
                  continue;
              }
              if ( query.startsWith('[*]', i) ) {
                  mv ||= this.#CHILDREN;
                  steps.push({ mv, k: '*' });
                  i += 3;
                  mv = this.#UNDEFINED;
                  continue;
              }
              const r = this.#consumeIdentifier(query, i+1);
              if ( r === undefined ) { return; }
              mv ||= this.#CHILDREN;
              steps.push({ mv, k: r.s });
              i = r.i + 1;
              mv = this.#UNDEFINED;
          }
          if ( steps.length === 0 ) { return; }
          if ( mv !== this.#UNDEFINED ) { return; }
          return { steps, i };
      }
      #evaluate(steps, pathin) {
          let resultset = [];
          if ( Array.isArray(steps) === false ) { return resultset; }
          for ( const step of steps ) {
              switch ( step.mv ) {
              case this.#ROOT:
                  resultset = [ [ '$' ] ];
                  break;
              case this.#CURRENT:
                  if ( step.op ) {
                      const { obj, key } = this.#resolvePath(pathin);
                      if ( obj === undefined ) { return []; }
                      const outcome = this.#evaluateExpr(step, obj, key);
                      if ( outcome !== true ) { break; }
                  }
                  resultset = [ pathin ];
                  break;
              case this.#CHILDREN:
              case this.#DESCENDANTS: {
                  if ( resultset.length === 0 ) { break; }
                  resultset = this.#getMatches(resultset, step);
                  break;
              }
              case this.#QUANTIFIER: {
                  const { length } = resultset;
                  if ( length < step.min || length > step.max ) { return []; }
                  resultset = [];
                  break;
              }
              default:
                  break;
              }
          }
          return resultset;
      }
      #getMatches(listin, step) {
          const listout = [];
          for ( const pathin of listin ) {
              const { value: owner } = this.#resolvePath(pathin);
              if ( owner === undefined ) { continue; }
              if ( step.steps ) {
                  this.#getMatchesFromExpr(pathin, step, owner, listout);
                  continue;
              }
              const iter = this.#expandKey(owner, step.k);
              if ( iter ) {
                  for ( const k of iter ) {
                      const outcome = this.#evaluateExpr(step, owner, k);
                      if ( outcome !== true ) { continue; }
                      listout.push([ ...pathin, k ]);
                  }
              }
              if ( step.mv !== this.#DESCENDANTS ) { continue; }
              for ( const { obj, key, path } of this.#getDescendants(owner, true) ) {
                  const iter = this.#expandKey(obj[key], step.k);
                  if ( iter === undefined ) { continue; }
                  for ( const k of iter ) {
                      const outcome = this.#evaluateExpr(step, obj[key], k);
                      if ( outcome !== true ) { continue; }
                      listout.push([ ...pathin, ...path, k ]);
                  }
              }
          }
          return listout;
      }
      #expandKey(owner, k) {
          if ( typeof owner !== 'object' || owner === null ) { return; }
          if ( Array.isArray(k) ) {
              const out = [];
              for ( const a of k ) {
                  const iter = this.#expandKey(owner, a);
                  if ( iter === undefined ) { continue; }
                  out.push(...iter);
              }
              return out;
          }
          if ( typeof k === 'number' ) {
              if ( Array.isArray(owner) === false ) { return; }
              return [ k >= 0 ? k : owner.length + k ];
          }
          if ( k === '*' ) {
              if ( Array.isArray(owner) ) { return owner.keys(); }
              return JSONPath.keys(owner);
          }
          if ( k instanceof JSONPath.Regex ) {
              const out = [];
              for ( const key of JSONPath.keys(owner) ) {
                  if ( k.test(key) === false ) { continue; }
                  out.push(key);
              }
              return out;
          }
          return [ k ];
      }
      #getMatchesFromExpr(pathin, step, owner, out) {
          const recursive = step.mv === this.#DESCENDANTS;
          const v2 = this.#compiled.v2 || recursive || Array.isArray(owner);
          for ( const { path } of this.#getDescendants(owner, recursive) ) {
              const q = v2 ? [ ...pathin, ...path ] : pathin;
              const r = this.#evaluate(step.steps, q);
              if ( Boolean(r?.length) === false ) { continue; }
              out.push(q);
              if ( v2 === false ) { break; }
          }
      }
      #getDescendants(v, recursive) {
          const iterator = {
              next() {
                  const n = this.stack.length;
                  if ( n === 0 ) {
                      this.value = undefined;
                      this.done = true;
                      return this;
                  }
                  const details = this.stack[n-1];
                  const entry = details.keys.next();
                  if ( entry.done ) {
                      this.stack.pop();
                      this.path.pop();
                      return this.next();
                  }
                  this.path[n-1] = entry.value;
                  this.value = {
                      obj: details.obj,
                      key: entry.value,
                      path: this.path.slice(),
                  };
                  const v = this.value.obj[this.value.key];
                  if ( recursive && typeof v === 'object' && v !== null && this.seen.has(v) === false ) {
                      if ( Array.isArray(v) ) {
                          this.stack.push({ obj: v, keys: v.keys() });
                      } else {
                          this.stack.push({ obj: v, keys: JSONPath.keys(v).values() });
                      }
                      this.seen.add(v);
                  }
                  return this;
              },
              path: [],
              value: undefined,
              done: false,
              stack: [],
              seen: new WeakSet(),
              [Symbol.iterator]() { return this; },
          };
          if ( Array.isArray(v) ) {
              iterator.stack.push({ obj: v, keys: v.keys() });
          } else if ( typeof v === 'object' && v !== null ) {
              iterator.stack.push({ obj: v, keys: JSONPath.keys(v).values() });
          }
          return iterator;
      }
      #consumeIdentifier(query, i) {
          const keys = [];
          let needIdentifier = true;
          while ( i < query.length ) {
              const c0 = query.charCodeAt(i);
              if ( c0 === 0x5D /* ] */ ) { break; }
              if ( c0 === 0x20 /* SPACE */ ) {
                  i += 1;
                  continue;
              }
              if ( c0 === 0x2C /* , */ ) {
                  if ( needIdentifier ) { return; }
                  i += 1;
                  needIdentifier = true;
                  continue;
              }
              if ( c0 === 0x22 /* " */ || c0 === 0x27 /* ' */ ) {
                  const r = this.#untilChar(query, c0, i+1);
                  if ( r === undefined ) { return; }
                  keys.push(r.s);
                  i = r.i;
                  needIdentifier = false;
                  continue;
              }
              if ( c0 === 0x2D /* - */ || c0 >= 0x30 && c0 <= 0x39 ) {
                  const match = this.#reIndice.exec(query.slice(i));
                  if ( match === null ) { return; }
                  const indice = parseInt(query.slice(i), 10);
                  keys.push(indice);
                  i += match[0].length;
                  needIdentifier = false;
                  continue;
              }
              if ( this.v2 ) { return; }
              const r = this.#consumeUnquotedIdentifier(query, i);
              if ( r === undefined ) { return; }
              keys.push(r.s);
              i = r.i;
          }
          if ( needIdentifier ) { return; }
          return { s: keys.length === 1 ? keys[0] : keys, i };
      }
      #consumeUnquotedIdentifier(query, i) {
          if ( query.charCodeAt(i) === 0x2F /* / */ ) {
              const r = this.#untilChar(query, 0x2F, i+1);
              if ( r === undefined ) { return; }
              let re;
              try { re = new JSONPath.Regex(r.s); } catch { return; }
              return { s: re, i: r.i };
          }
          const match = this.#reUnquotedIdentifier.exec(query.slice(i));
          if ( match === null ) { return; }
          return { s: match[0], i: i + match[0].length };
      }
      #untilChar(query, targetCharCode, i) {
          const len = query.length;
          const parts = [];
          let beg = i, end = i;
          for (;;) {
              if ( end === len ) { return; }
              const c = query.charCodeAt(end);
              if ( c === targetCharCode ) {
                  parts.push(query.slice(beg, end));
                  end += 1;
                  break;
              }
              if ( c === 0x5C /* \ */ && (end+1) < len ) {
                  const d = query.charCodeAt(end+1);
                  if ( d === targetCharCode ) {
                      parts.push(query.slice(beg, end));
                      end += 1;
                      beg = end;
                  }
              }
              end += 1;
          }
          return { s: parts.join(''), i: end };
      }
      #compileExpr(query, step, i) {
          if ( query.startsWith('=/', i) ) {
              const r = this.#untilChar(query, 0x2F /* / */, i+2);
              if ( r === undefined ) { return i; }
              const match = /^[i]/.exec(query.slice(r.i));
              try {
                  step.rval = new JSONPath.Regex(r.s, match && match[0] || undefined);
              } catch { return; }
              step.op = 're';
              if ( match ) { r.i += match[0].length; }
              return r.i;
          }
          const match = this.#reExpr.exec(query.slice(i));
          if ( match === null ) { return; }
          const op = match[1], rval = match[2];
          if ( rval.charCodeAt(0) === 0x27 /* ' */ ) {
              const r = this.#untilChar(rval, 0x27, 1);
              if ( r === undefined ) { return; }
              step.rval = r.s;
              step.op = op;
          } else {
              try {
                  step.rval = JSON.parse(rval);
                  step.op = op;
              } catch { return; }
          }
          return i + match[0].length - 1;
      }
      #resolvePath(path) {
          if ( path.length === 0 ) { return { value: this.#root }; }
          const key = path.at(-1);
          let obj = this.#root
          for ( let i = 0, n = path.length-1; i < n; i++ ) {
              obj = obj[path[i]];
              if ( obj instanceof Object === false ) { return {}; }
          }
          return { obj, key, value: obj[key] };
      }
      #evaluateExpr(step, owner, k) {
          if ( owner === undefined || owner === null ) { return; }
          const hasOwn = owner[k] !== undefined || JSONPath.hasOwn(owner, k);
          if ( step.op !== undefined && hasOwn === false ) { return; }
          const target = step.not !== true;
          const v = owner[k];
          switch ( step.op ) {
          case '==': return (v === step.rval) === target;
          case '!=': return (v !== step.rval) === target;
          case  '<': return (v < step.rval) === target;
          case '<=': return (v <= step.rval) === target;
          case  '>': return (v > step.rval) === target;
          case '>=': return (v >= step.rval) === target;
          case '^=': return `${v}`.startsWith(step.rval) === target;
          case '$=': return `${v}`.endsWith(step.rval) === target;
          case '*=': return `${v}`.includes(step.rval) === target;
          case 're': return step.rval.test(`${v}`);
          default: break;
          }
          return hasOwn === target;
      }
      #modifyVal(obj, key) {
          let { modify, rval } = this.#compiled;
          if ( typeof rval === 'string' ) {
              rval = rval.replace('${now}', `${Date.now()}`);
          }
          switch ( modify ) {
          case undefined:
              obj[key] = rval;
              break;
          case '+': {
              if ( rval instanceof Object === false ) { return; }
              const lval = obj[key];
              if ( lval instanceof Object === false ) { return; }
              if ( Array.isArray(lval) ) {
                  if ( Array.isArray(rval) ) {
                      lval.push(...rval); break;
                  }
                  lval.push(rval); break;
              }
              for ( const [ k, v ] of JSONPath.entries(rval) ) {
                  lval[k] = v;
              }
              break;
          }
          case 'call': {
              const entries = rval.slice();
              if ( entries.length < 2 ) { break; }
              entries.forEach((a, i, aa) => {
                  if ( a === '${obj}' ) { aa[i] = obj; }
                  else if ( a === '${key}' ) { aa[i] = key; }
                  else if ( a === '${val}' ) { aa[i] = obj[key]; }
              });
              const instance = entries[0] ?? self;
              instance[entries[1]](...entries.slice(2));
              break;
          }
          case 'repl': {
              const lval = obj[key];
              if ( typeof lval !== 'string' ) { return; }
              if ( this.#compiled.re === undefined ) {
                  this.#compiled.re = null;
                  try {
                      this.#compiled.re = rval.regex !== undefined
                          ? new JSONPath.Regex(rval.regex, rval.flags)
                          : new JSONPath.Regex(rval.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
                  } catch { }
              }
              if ( this.#compiled.re === null ) { return; }
              obj[key] = lval.replace(this.#compiled.re, rval.replacement);
              break;
          }
          default:
              break;
          }
      }
  }

  // edit-inbound-object / trusted-edit-inbound-object: edits a copy of the
  // object passed as an argument to a method (YouTube's player request goes
  // through JSON.stringify) before the method sees it. The untrusted form may
  // only remove properties. From uBlock's src/js/resources/json-edit.js.
  function editInboundObjectFn(trusted, propChain = '', argPosRaw = '', jsonq = '') {
    if (propChain === '') return;
    const jsonp = JSONPath.create(jsonq);
    if (jsonp.valid === false || (jsonp.value !== undefined && trusted !== true)) return;
    const argPos = parseInt(argPosRaw, 10);
    if (isNaN(argPos)) return;
    const getArgPos = (args) => {
      if (isArray(args) === false) return;
      if (argPos >= 0) return args.length <= argPos ? undefined : argPos;
      return args.length < -argPos ? undefined : args.length + argPos;
    };
    const editObj = (obj) => {
      let clone;
      try { clone = ReflectApply(nativeStructuredClone, win, [obj]); } catch (e) { /* not cloneable */ }
      if (typeof clone !== 'object' || clone === null) return;
      const objAfter = jsonp.apply(clone);
      return objAfter === undefined ? undefined : objAfter;
    };
    proxyApply(propChain, (context) => {
      const i = getArgPos(context.callArgs);
      if (i !== undefined) {
        const objBefore = context.callArgs[i];
        if (typeof objBefore === 'object') {
          const objAfter = editObj(objBefore);
          if (objAfter) context.callArgs[i] = objAfter;
        }
      }
      return context.reflect();
    });
  }

  // json-edit-fetch-response / trusted-json-edit-fetch-response: edits the
  // JSON body of matching fetch() responses. From uBlock's json-edit.js.
  function jsonEditFetchResponseFn(trusted, jsonq = '', ...varargs) {
    const jsonp = JSONPath.create(jsonq);
    if (jsonp.valid === false || (jsonp.value !== undefined && trusted !== true)) return;
    const extraArgs = uboParseVarargs(varargs);
    const shouldHandle = propsMatcher(extraArgs.propsToMatch);
    proxyApply('fetch', (context) => {
      const args = context.callArgs;
      const fetchPromise = context.reflect();
      let d;
      try { d = fetchDetails(args); } catch (e) { return fetchPromise; }
      if (!shouldHandle(d)) return fetchPromise;
      return fetchPromise.then((responseBefore) => {
        const response = responseBefore.clone();
        return response.json().then((obj) => {
          if (typeof obj !== 'object') return responseBefore;
          const objAfter = jsonp.apply(obj);
          if (objAfter === undefined) return responseBefore;
          const init = { status: responseBefore.status, statusText: responseBefore.statusText, headers: responseBefore.headers };
          const responseAfter = typeof NativeResponse.json === 'function'
            ? NativeResponse.json(objAfter, init)
            : new NativeResponse(JSONStringify(objAfter), init);
          try {
            Object.defineProperties(responseAfter, {
              ok: { value: responseBefore.ok },
              redirected: { value: responseBefore.redirected },
              type: { value: responseBefore.type },
              url: { value: responseBefore.url },
            });
          } catch (e) { /* ignore */ }
          return responseAfter;
        }).catch(() => responseBefore);
      }).catch(() => fetchPromise);
    });
  }

  // ------------------------------------------- uBlock DOM and timer scripts
  // trusted-prevent-dom-bypass: when an element is inserted through the given
  // method, any same-origin frame it carries gets this window's (patched)
  // functions, so a page cannot fetch an unpatched copy from a fresh iframe.
  // From uBlock's src/js/resources/scriptlets.js.
  function trustedPreventDomBypass(methodPath = '', targetProp = '') {
    if (methodPath === '') return;
    const elemQSA = win.Element.prototype.querySelectorAll;
    const fragQSA = win.DocumentFragment.prototype.querySelectorAll;
    proxyApply(methodPath, (context) => {
      // Collect frames before the call: a DocumentFragment empties once inserted.
      const elems = new Set();
      for (const arg of context.callArgs) {
        let descendants;
        if (arg instanceof HTMLElement) {
          elems.add(arg);
          descendants = elemQSA.call(arg, 'iframe,frame,object');
        } else if (arg instanceof DocumentFragment) {
          descendants = fragQSA.call(arg, 'iframe,frame,object');
        }
        if (descendants === undefined) continue;
        for (const elem of descendants) elems.add(elem);
      }
      const r = context.reflect();
      if (elems.size === 0) return r;
      for (const elem of elems) {
        try {
          if (`${elem.contentWindow}` !== '[object Window]') continue;
          if (elem.contentWindow.location.href !== 'about:blank') {
            if (elem.contentWindow.location.href !== win.location.href) continue;
          }
          if (targetProp !== '') {
            for (let chain of targetProp.split(/\s+/)) {
              let me = win, it = elem.contentWindow;
              for (;;) {
                const pos = chain.indexOf('.');
                if (pos === -1) break;
                const prop = chain.slice(0, pos);
                me = me[prop]; it = it[prop];
                chain = chain.slice(pos + 1);
              }
              it[chain] = me[chain];
            }
          } else {
            // Hand out this window only while the frame is same-origin (usable
            // for a bypass); once it navigates away, give the real one back.
            const realWin = elem.contentWindow;
            ObjectDefine(elem, 'contentWindow', {
              get() {
                try { void realWin.location.href; } catch (e) { return realWin; }
                return win;
              },
            });
          }
        } catch (e) { /* cross-origin or detached */ }
      }
      return r;
    });
  }

  // adjust-setTimeout (nano-stb): scales the delay of matching timers, e.g. to
  // skip a page's forced wait. From uBlock's scriptlets.js, after NanoFilters.
  function adjustSetTimeout(needleArg = '', delayArg = '', boostArg = '') {
    if (typeof needleArg !== 'string') return;
    const reNeedle = uboPatternToRegex(needleArg);
    let delay = delayArg !== '*' ? parseInt(delayArg, 10) : -1;
    if (isNaN(delay) || isFinite(delay) === false) delay = 1000;
    let boost = parseFloat(boostArg);
    boost = isNaN(boost) === false && isFinite(boost) ? Math.min(Math.max(boost, 0.001), 50) : 0.05;
    win.setTimeout = new NativeProxy(win.setTimeout, {
      apply(target, thisArg, args) {
        const [a, b] = args;
        if ((delay === -1 || b === delay) && reNeedle.test(a.toString())) args[1] = b * boost;
        return target.apply(thisArg, args);
      },
    });
  }

  // replace-node-text (rpnt) / remove-node-text (rmnt): rewrites the text of
  // matching nodes, such as an inline <script>, before it runs. These run in
  // the isolated world, as in uBlock. From uBlock's scriptlets.js.
  function replaceNodeTextFn(nodeName = '', pattern = '', replacement = '', ...varargs) {
    const reNodeName = uboPatternToRegex(nodeName, 'i', true);
    const rePattern = uboPatternToRegex(pattern, 'gms');
    const extraArgs = uboParseVarargs(varargs);
    const reIncludes = extraArgs.includes || extraArgs.condition
      ? uboPatternToRegex(extraArgs.includes || extraArgs.condition, 'ms') : null;
    const reExcludes = extraArgs.excludes ? uboPatternToRegex(extraArgs.excludes, 'ms') : null;
    // Pages that enforce Trusted Types only accept TrustedScript for a script's text.
    const textContentFactory = (() => {
      const out = { createScript: (x) => x };
      const tt = win.trustedTypes;
      if (tt instanceof Object && typeof tt.getPropertyType === 'function'
        && tt.getPropertyType('script', 'textContent') === 'TrustedScript') {
        return tt.createPolicy(randomToken(), out);
      }
      return out;
    })();
    let sedCount = extraArgs.sedCount ?? Number.MAX_SAFE_INTEGER;
    const handleNode = (node) => {
      const before = node.textContent;
      if (reIncludes) {
        reIncludes.lastIndex = 0;
        if (RegExpTest(reIncludes, before) === false) return;
      }
      if (reExcludes) {
        reExcludes.lastIndex = 0;
        if (RegExpTest(reExcludes, before)) return;
      }
      rePattern.lastIndex = 0;
      if (RegExpTest(rePattern, before) === false) return;
      rePattern.lastIndex = 0;
      const after = pattern !== '' ? before.replace(rePattern, replacement) : replacement;
      node.textContent = node.nodeName === 'SCRIPT' ? textContentFactory.createScript(after) : after;
      sedCount -= 1;
    };
    const handleTree = (root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      const { currentScript } = document;
      let count = 0;
      for (;;) {
        const node = walker.nextNode();
        if (node === null) break;
        count += 1;
        if (node === currentScript) continue;
        if (reNodeName.test(node.nodeName)) handleNode(node);
        else if (node.nodeName === 'TEMPLATE') count += handleTree(node.content);
        else continue;
        if (sedCount === 0) break;
      }
      return count;
    };
    if (document.documentElement) handleTree(document.documentElement);
    const stay = Boolean(extraArgs.stay);
    if (sedCount === 0 && stay === false) return;
    const stop = (takeRecord = true) => {
      const mutations = takeRecord ? observer.takeRecords() : [];
      observer.disconnect();
      handleMutations(mutations);
    };
    const handleMutations = (mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (reNodeName.test(node.nodeName)) handleNode(node);
          else if (node.nodeName === 'TEMPLATE') handleTree(node.content);
          else continue;
          if (sedCount === 0) return stop(false);
        }
      }
    };
    const observer = new MutationObserver(handleMutations);
    observer.observe(document, { childList: true, subtree: true });
    if (stay) return;
    runAt(() => {
      const quitAfter = extraArgs.quitAfter ?? 0;
      if (quitAfter === 0) return stop();
      nativeSetTimeout(() => { stop(); }, quitAfter);
    }, 'interactive');
  }
  function replaceNodeText(nodeName, pattern, replacement, ...extraArgs) {
    replaceNodeTextFn(nodeName, pattern, replacement, ...extraArgs);
  }
  function removeNodeText(nodeName, includes, ...extraArgs) {
    replaceNodeTextFn(nodeName, '', '', 'includes', includes || '', ...extraArgs);
  }

  // --------------------------------------------------------------- run
  const IMPL = {
    'abort-on-property-read': abortOnPropertyRead,
    'abort-on-property-write': abortOnPropertyWrite,
    'set-constant': setConstant,
    'abort-current-script': abortCurrentScript,
    'no-setTimeout-if': noSetTimeoutIf,
    'addEventListener-defuser': addEventListenerDefuser,
    'no-window-open-if': noWindowOpenIf,
    'json-prune': jsonPrune,
    'json-prune-fetch-response': jsonPruneFetchResponse,
    'json-prune-xhr-response': jsonPruneXhrResponse,
    'no-fetch-if': noFetchIf,
    'no-xhr-if': noXhrIf,
    'remove-attr': removeAttr,
    'trusted-replace-fetch-response': trustedReplaceFetchResponse,
    'trusted-replace-xhr-response': trustedReplaceXhrResponse,
    'edit-inbound-object': (...a) => editInboundObjectFn(false, ...a),
    'trusted-edit-inbound-object': (...a) => editInboundObjectFn(true, ...a),
    'json-edit-fetch-response': (...a) => jsonEditFetchResponseFn(false, ...a),
    'trusted-json-edit-fetch-response': (...a) => jsonEditFetchResponseFn(true, ...a),
    'trusted-prevent-dom-bypass': trustedPreventDomBypass,
    'adjust-setTimeout': adjustSetTimeout,
    'trusted-replace-node-text': replaceNodeText,
    'remove-node-text': removeNodeText,
  };
  for (const [sig, call] of calls) {
    if (except.has(sig)) continue;
    const fn = IMPL[call[0]];
    if (!fn) continue;
    try { fn(...call.slice(1)); } catch (e) { /* one broken rule must not stop the rest */ }
  }
})();
