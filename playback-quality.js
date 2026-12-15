// @ts-check
/**
 * Spicetify extension: playback-quality pill.
 *
 * Shows a semi-transparent acrylic pill in Spotify's top navigation bar (between
 * Marketplace and Home) with the current playback quality:
 *   - "Lossless 24-bit" / "Lossless 16-bit"
 *   - "Lossless (checking...)"
 *   - "Lossless"
 *   - "Very High (~320 kbps)", "High (~160 kbps)", "Normal (~96 kbps)", "Low (~24 kbps)"
 *   - "Quality unknown"
 *
 * Install: copy to Spicetify's Extensions folder, then:
 *   spicetify config extensions playback-quality.js
 *   spicetify apply
 *
 * Manual teardown from DevTools: globalThis.audioQualityCleanup()
 *
 * Pure plain-DOM JavaScript, no React, no external dependencies, no localStorage,
 * no network calls, no eval/Function, no innerHTML, no synthetic clicks or key events.
 */

/** @typedef {16 | 24} BitDepth */
/** @typedef {"LOW" | "NORMAL" | "HIGH" | "VERY_HIGH"} LossyTier */
/** @typedef {LossyTier | "HIFI" | "HIFI24"} BitrateLevelName */
/** @typedef {"NONE" | "OFF" | "ON"} HifiStatusName */

/**
 * @typedef {{ kind: "unknown" }
 *   | { kind: "lossy", tier: LossyTier }
 *   | { kind: "lossless", bits: BitDepth | null, level: "HIFI" | "HIFI24" | null }} Quality
 */

/**
 * @typedef {{ kind: "known", bits: BitDepth }
 *   | { kind: "checking" }
 *   | { kind: "unreadable" }} DepthState
 */

/** @typedef {{ text: string, tone: "lossless" | "lossy" | "unknown" }} PillView */

/**
 * @typedef {object} Snapshot
 * @property {string | null} uri
 * @property {Quality} quality
 * @property {string | null} source
 * @property {unknown} rawQuality
 */

/**
 * @typedef {object} SpicetifyLike
 * @property {{ addEventListener: (type: string, cb: () => void) => void,
 *              removeEventListener?: (type: string, cb: () => void) => void,
 *              data?: unknown }} Player
 * @property {{ PlayerAPI?: { getState?: () => unknown, _state?: unknown,
 *              getEvents?: () => { addListener?: (type: string, cb: () => void) => unknown,
 *              removeListener?: (type: string, cb: () => void) => void } } }} [Platform]
 * @property {(message: string, isError?: boolean, msTimeout?: number) => void} [showNotification]
 */

/**
 * @typedef {object} TimerApi
 * @property {(callback: () => void, delayMs: number) => unknown} setTimeout
 * @property {(handle: unknown) => void} clearTimeout
 * @property {(callback: () => void, periodMs: number) => unknown} setInterval
 * @property {(handle: unknown) => void} clearInterval
 */

/** @typedef {Pick<Console, "log" | "warn">} ConsoleLike */
/** @typedef {Window & typeof globalThis & { audioQualityCleanup?: () => void, __AUDIO_QUALITY_TEST_MODE__?: boolean, __audioQualityTestApi?: unknown }} HostWindow */

/**
 * @typedef {object} ExtensionEnv
 * @property {Document} doc
 * @property {HostWindow} win
 * @property {() => SpicetifyLike | undefined} getSpicetify
 * @property {() => number} now
 * @property {TimerApi} timers
 * @property {ConsoleLike} console
 */

(function playbackQualityExtension() {
  "use strict";

  // ===========================================================================
  // 1. Constants
  // ===========================================================================

  const PILL_ID = "spicetify-audio-quality-pill";
  const CLEANUP_KEY = "audioQualityCleanup";
  const LOG_PREFIX = "[AudioQuality]";

  const LIMITS = Object.freeze({
    cacheCapacity: 100,
    checkTimeoutMs: 900,
    checkPollMs: 100,
    manualRecheckDelayMs: 150,
    observerThrottleMs: 60,
    heartbeatMs: 5000,
    spicetifyWaitMs: 100,
    spicetifyMaxWaits: 600,
    maxTextScan: 100_000,
  });

  const SONGCHANGE_FOLLOWUP_DELAYS_MS = Object.freeze([150, 450, 900]);
  const NAV_MOUNT_RETRY_DELAYS_MS = Object.freeze([150, 400, 1000, 2500]);

  const SELECTORS = Object.freeze({
    globalNav: [
      "#global-nav-bar",
      ".Root__globalNav",
      ".main-globalNav-navContainer",
      ".main-topBar-container",
    ],
    historyContainer: [
      ".main-globalNav-historyButtonsContainer",
      ".main-globalNav-historyButtonsWrapper",
    ],
    searchContainer: [
      ".main-globalNav-searchContainer",
    ],
    marketplace: [
      '.custom-navlink[aria-label*="Marketplace" i]',
      ".custom-navlink",
      'a[href="/marketplace"]',
      'button[aria-label*="Marketplace" i]',
      ".custom-navlinks-scrollable_container",
    ],
    home: [
      '[data-testid="home-button"]',
      '[data-testid="global-nav-home-button"]',
      ".main-globalNav-searchContainer .main-globalNav-navLink",
      '.main-globalNav-navLink[aria-label="Home"]',
      'button[aria-label="Home"]',
      'a[href="/"]',
    ],
    passiveDevicePanels: [
      '[data-testid="connect-device-picker"]',
      '[data-testid="device-picker"]',
      ".connect-device-list-container",
      "aside",
      '[role="dialog"]',
    ],
  });

  /** @type {Readonly<Record<LossyTier, { label: string, kbps: number }>>} */
  const LOSSY_TIERS = Object.freeze({
    LOW: { label: "Low", kbps: 24 },
    NORMAL: { label: "Normal", kbps: 96 },
    HIGH: { label: "High", kbps: 160 },
    VERY_HIGH: { label: "Very High", kbps: 320 },
  });

  const LEVEL_BY_CODE = /** @type {const} */ ([null, "LOW", "NORMAL", "HIGH", "VERY_HIGH", "HIFI", "HIFI24"]);
  /** @type {Readonly<Record<string, BitrateLevelName>>} */
  const LEVEL_BY_TOKEN = Object.freeze({
    LOW: "LOW",
    NORMAL: "NORMAL",
    HIGH: "HIGH",
    VERYHIGH: "VERY_HIGH",
    HIFI: "HIFI",
    HIFI24: "HIFI24",
  });

  const HIFI_BY_CODE = /** @type {const} */ (["NONE", "OFF", "ON"]);
  /** @type {Readonly<Record<string, HifiStatusName>>} */
  const HIFI_BY_TOKEN = Object.freeze({ NONE: "NONE", OFF: "OFF", ON: "ON" });

  const NON_CONTAINER_TAGS = new Set(["VIDEO", "IFRAME", "CANVAS", "IMG", "AUDIO", "OBJECT", "EMBED"]);
  const DEPTH_RE = /Lossless\s+(16|24)-bit/gi;
  const URI_RE = /^spotify:[a-z_]+:\S{1,190}$/;

  const REDACTED = "[REDACTED]";
  const REDACT_LIMITS = Object.freeze({ maxDepth: 6, maxKeys: 50, maxItems: 20, maxString: 200, maxScan: 2048 });
  const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const QUALITY_KEYS_PRINTED = new Set([
    "bitrateLevel",
    "bitrate_level",
    "hifiStatus",
    "hifi_status",
    "strategy",
    "targetBitrateLevel",
    "target_bitrate_level",
    "targetBitrateAvailable",
    "target_bitrate_available",
  ]);
  const SAFE_ENUM_VALUE_RE = /^[A-Za-z0-9_.-]{1,40}$/;
  const SAFE_KEY_NAME_RE = /^[A-Za-z0-9_]{1,40}$/;
  const SENSITIVE_KEY_RE =
    /token|secret|passw|auth|bearer|cookie|session|credential|api[-_]?key|private|signature|e[-_]?mail|phone|user|owner|account|display[-_]?name|device|uuid|guid|(?:^|[-_])ids?$|^ip$|ip[-_]?addr|country|market|locale|birth|geo|location|premium|product|subscription|uri|url|href|referrer|origin|context/i;
  const CAMEL_ID_KEY_RE = /[a-z0-9]Ids?$/;
  /** @type {ReadonlyArray<RegExp>} */
  const SENSITIVE_VALUE_PATTERNS = [
    /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g,
    /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,24}/g,
    /spotify:(?:user|collection):[^\s:]+/gi,
    /(?:open\.spotify\.com)?\/user\/[A-Za-z0-9_.~%-]+/gi,
    /\b[A-Za-z0-9_+/=-]{32,}\b/g,
  ];

  // ===========================================================================
  // 2. Pure helpers
  // ===========================================================================

  /**
   * @param {unknown} value
   * @returns {value is Record<string, unknown>}
   */
  function isRecord(value) {
    return typeof value === "object" && value !== null;
  }

  /**
   * @param {unknown} error
   * @returns {string}
   */
  function describeError(error) {
    if (error instanceof Error) {
      return `${error.name}: ${error.message}`;
    }
    return typeof error === "string" ? error : Object.prototype.toString.call(error);
  }

  /**
   * @param {unknown} raw
   * @returns {string | null}
   */
  function normalizeEnumToken(raw) {
    if (typeof raw !== "string") return null;
    const token = raw.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
    return token.length > 0 && token.length <= 40 ? token : null;
  }

  /**
   * @template {string} N
   * @param {unknown} raw
   * @param {ReadonlyArray<N | null>} byCode
   * @param {Readonly<Record<string, N>>} byToken
   * @param {RegExp} prefix
   * @returns {N | null}
   */
  function parseEnum(raw, byCode, byToken, prefix) {
    if (typeof raw === "number") return Number.isInteger(raw) ? (byCode[raw] ?? null) : null;
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (/^\d{1,2}$/.test(trimmed)) return parseEnum(Number(trimmed), byCode, byToken, prefix);
    const token = normalizeEnumToken(trimmed)?.replace(prefix, "") ?? null;
    return token !== null && Object.hasOwn(byToken, token) ? (byToken[token] ?? null) : null;
  }

  /**
   * @param {unknown} raw
   * @returns {BitrateLevelName | null}
   */
  function parseBitrateLevel(raw) {
    return parseEnum(raw, LEVEL_BY_CODE, LEVEL_BY_TOKEN, /^BITRATELEVEL/);
  }

  /**
   * @param {unknown} raw
   * @returns {HifiStatusName | null}
   */
  function parseHifiStatus(raw) {
    return parseEnum(raw, HIFI_BY_CODE, HIFI_BY_TOKEN, /^HIFISTATUS/);
  }

  /**
   * Classifies quality from bitrateLevel and hifiStatus.
   * Spotify reports 5 (HIFI) for 16-bit lossless and 6 (HIFI24) for 24-bit lossless.
   * @param {BitrateLevelName | null} level
   * @param {HifiStatusName | null} hifi
   * @returns {Quality}
   */
  function classifyQuality(level, hifi) {
    if (level === "HIFI24") return { kind: "lossless", bits: 24, level: "HIFI24" };
    if (level === "HIFI") return { kind: "lossless", bits: 16, level: "HIFI" };
    if (level !== null) return { kind: "lossy", tier: level };
    if (hifi === "ON") return { kind: "lossless", bits: null, level: null };
    return { kind: "unknown" };
  }

  /**
   * @param {Quality} quality
   * @param {DepthState} depth
   * @returns {PillView}
   */
  function describePill(quality, depth) {
    switch (quality.kind) {
      case "lossless":
        if (depth.kind === "known") return { text: `Lossless ${depth.bits}-bit`, tone: "lossless" };
        if (depth.kind === "checking") return { text: "Lossless (checking...)", tone: "lossless" };
        return { text: "Lossless", tone: "lossless" };
      case "lossy": {
        const tier = LOSSY_TIERS[quality.tier];
        return { text: `${tier.label} (~${tier.kbps} kbps)`, tone: "lossy" };
      }
      default:
        return { text: "Quality unknown", tone: "unknown" };
    }
  }

  /**
   * @param {unknown} state
   * @returns {string | null}
   */
  function extractTrackUri(state) {
    if (!isRecord(state)) return null;
    for (const key of /** @type {const} */ (["item", "track"])) {
      const holder = state[key];
      if (isRecord(holder) && typeof holder.uri === "string" && URI_RE.test(holder.uri)) return holder.uri;
    }
    return null;
  }

  /**
   * @param {unknown} state
   * @returns {{ level: BitrateLevelName | null, hifi: HifiStatusName | null, raw: unknown } | null}
   */
  function extractQualityFields(state) {
    if (!isRecord(state)) return null;
    const raw = state.playbackQuality ?? state.playback_quality;
    if (!isRecord(raw)) return null;
    return {
      level: parseBitrateLevel(raw.bitrateLevel ?? raw.bitrate_level),
      hifi: parseHifiStatus(raw.hifiStatus ?? raw.hifi_status),
      raw,
    };
  }

  /**
   * @param {ReadonlyArray<{ name: string, read: () => unknown }>} sources
   * @param {(name: string, error: unknown) => void} [onError]
   * @returns {Snapshot}
   */
  function readSnapshot(sources, onError) {
    /** @type {Snapshot | null} */
    let firstWithUri = null;
    for (const { name, read } of sources) {
      try {
        const state = read();
        const uri = extractTrackUri(state);
        const fields = extractQualityFields(state);
        const quality = fields
          ? classifyQuality(fields.level, fields.hifi)
          : /** @type {Quality} */ ({ kind: "unknown" });
        /** @type {Snapshot} */
        const candidate = { uri, quality, source: name, rawQuality: fields?.raw };
        if (quality.kind !== "unknown") return candidate;
        if (uri !== null && firstWithUri === null) firstWithUri = candidate;
      } catch (error) {
        onError?.(name, error);
      }
    }
    return firstWithUri ?? { uri: null, quality: { kind: "unknown" }, source: null, rawQuality: undefined };
  }

  /**
   * @param {unknown} text
   * @returns {{ kind: "none" } | { kind: "depth", bits: BitDepth } | { kind: "ambiguous" }}
   */
  function extractDepthFromText(text) {
    if (typeof text !== "string" || text.length === 0) return { kind: "none" };
    const bounded = text.length > LIMITS.maxTextScan ? text.slice(0, LIMITS.maxTextScan) : text;
    const found = new Set();
    for (const match of bounded.matchAll(DEPTH_RE)) found.add(match[1]);
    if (found.size === 0) return { kind: "none" };
    if (found.size > 1) return { kind: "ambiguous" };
    return { kind: "depth", bits: found.has("24") ? 24 : 16 };
  }

  /**
   * Bounded least-recently-used cache keyed by track URI.
   * @template {string} K
   * @template {object} V
   */
  class LruCache {
    #map = /** @type {Map<K, V>} */ (new Map());
    #capacity;

    /** @param {number} capacity */
    constructor(capacity) {
      if (!Number.isInteger(capacity) || capacity < 1) {
        throw new RangeError(`LruCache capacity must be a positive integer, got ${String(capacity)}`);
      }
      this.#capacity = capacity;
    }

    /** @returns {number} */
    get size() {
      return this.#map.size;
    }

    /**
     * @param {K} key
     * @returns {V | undefined}
     */
    get(key) {
      const value = this.#map.get(key);
      if (value === undefined) return undefined;
      this.#map.delete(key);
      this.#map.set(key, value);
      return value;
    }

    /**
     * @param {K} key
     * @returns {V | undefined}
     */
    peek(key) {
      return this.#map.get(key);
    }

    /**
     * @param {K} key
     * @param {V} value
     * @returns {this}
     */
    set(key, value) {
      this.#map.delete(key);
      this.#map.set(key, value);
      while (this.#map.size > this.#capacity) {
        const oldest = this.#map.keys().next();
        if (oldest.done) break;
        this.#map.delete(oldest.value);
      }
      return this;
    }

    /**
     * @param {K} key
     * @returns {boolean}
     */
    delete(key) {
      return this.#map.delete(key);
    }

    /** @returns {void} */
    clear() {
      this.#map.clear();
    }

    /** @returns {K[]} */
    keys() {
      return [...this.#map.keys()];
    }
  }

  // ---- redaction ------------------------------------------------------------

  /**
   * @param {object} target
   * @param {string} key
   * @param {unknown} value
   */
  function setOwn(target, key, value) {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  }

  /**
   * @param {string} key
   * @returns {boolean}
   */
  function isSensitiveKey(key) {
    return SENSITIVE_KEY_RE.test(key) || CAMEL_ID_KEY_RE.test(key) || key.toLowerCase() === "id" || PROTO_KEYS.has(key);
  }

  /**
   * @param {string} value
   * @returns {string}
   */
  function redactString(value) {
    const clipped = value.length > REDACT_LIMITS.maxScan;
    let result = clipped ? value.slice(0, REDACT_LIMITS.maxScan) : value;
    for (const pattern of SENSITIVE_VALUE_PATTERNS) result = result.replace(pattern, REDACTED);
    return clipped || result.length > REDACT_LIMITS.maxString
      ? `${result.slice(0, REDACT_LIMITS.maxString)}...[truncated]`
      : result;
  }

  /**
   * @param {unknown} uri
   * @returns {string | null}
   */
  function shortUri(uri) {
    if (typeof uri !== "string") return null;
    const match = /^spotify:(track|episode):([A-Za-z0-9]{4,64})$/.exec(uri);
    if (match) return `${match[1]}:...${match[2].slice(-4)}`;
    return `${/^spotify:([a-z_]+):/.exec(uri)?.[1] ?? "unknown"}:${REDACTED}`;
  }

  /**
   * @param {unknown} value
   * @returns {boolean}
   */
  function isPrintableScalar(value) {
    if (typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value);
    return typeof value === "string" && SAFE_ENUM_VALUE_RE.test(value) && redactString(value) === value;
  }

  /**
   * @param {unknown} raw
   * @returns {{ values: Record<string, unknown>, otherKeys: Array<{ key: string, type: string }> } | null}
   */
  function summarizeQuality(raw) {
    if (!isRecord(raw)) return null;
    /** @type {Record<string, unknown>} */
    const values = {};
    /** @type {Array<{ key: string, type: string }>} */
    const otherKeys = [];
    let count = 0;
    for (const [key, value] of Object.entries(raw)) {
      if (count++ >= REDACT_LIMITS.maxKeys) break;
      if (QUALITY_KEYS_PRINTED.has(key) && isPrintableScalar(value)) {
        setOwn(values, key, value);
      } else {
        otherKeys.push({
          key: SAFE_KEY_NAME_RE.test(key) ? key : "[odd key]",
          type: Array.isArray(value) ? "array" : value === null ? "null" : typeof value,
        });
      }
    }
    return { values, otherKeys };
  }

  /**
   * @param {unknown} value
   * @param {number} [depth]
   * @param {Set<object>} [path]
   * @returns {unknown}
   */
  function redact(value, depth = 0, path = new Set()) {
    try {
      if (typeof value !== "object" || value === null) {
        if (typeof value === "string") return redactString(value);
        if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
        if (typeof value === "boolean" || typeof value === "undefined") return value;
        if (typeof value === "bigint") return `${value}n`;
        if (typeof value === "symbol") return "[Symbol]";
        if (typeof value === "function") return "[Function]";
        return null;
      }
      if (depth >= REDACT_LIMITS.maxDepth) return "[MaxDepth]";
      if (path.has(value)) return "[Circular]";
      path.add(value);
      try {
        if (Array.isArray(value)) {
          const out = value.slice(0, REDACT_LIMITS.maxItems).map((item) => redact(item, depth + 1, path));
          if (value.length > REDACT_LIMITS.maxItems) out.push(`[+${value.length - REDACT_LIMITS.maxItems} more]`);
          return out;
        }
        /** @type {Record<string, unknown>} */
        const out = {};
        let count = 0;
        for (const [key, child] of Object.entries(value)) {
          if (count++ >= REDACT_LIMITS.maxKeys) {
            setOwn(out, "[truncated]", true);
            break;
          }
          setOwn(out, key, isSensitiveKey(key) ? REDACTED : redact(child, depth + 1, path));
        }
        return out;
      } finally {
        path.delete(value);
      }
    } catch {
      return "[Unreadable]";
    }
  }

  // ===========================================================================
  // 3. Environment helpers
  // ===========================================================================

  /**
   * @param {unknown} scope
   * @returns {SpicetifyLike | undefined}
   */
  function getSpicetify(scope) {
    if (!isRecord(scope)) return undefined;
    const spicetify = scope.Spicetify;
    if (!isRecord(spicetify)) return undefined;
    const player = spicetify.Player;
    if (!isRecord(player) || typeof player.addEventListener !== "function") return undefined;
    return /** @type {SpicetifyLike} */ (/** @type {unknown} */ (spicetify));
  }

  /** @returns {ExtensionEnv} */
  function createDefaultEnv() {
    const g = /** @type {HostWindow} */ (globalThis);
    return {
      doc: g.document,
      win: g,
      getSpicetify: () => getSpicetify(g),
      now: () => (typeof g.performance?.now === "function" ? g.performance.now() : Date.now()),
      timers: {
        setTimeout: (fn, ms) => g.setTimeout(fn, ms),
        clearTimeout: (handle) => g.clearTimeout(/** @type {number} */ (handle)),
        setInterval: (fn, ms) => g.setInterval(fn, ms),
        clearInterval: (handle) => g.clearInterval(/** @type {number} */ (handle)),
      },
      console: g.console,
    };
  }

  // ===========================================================================
  // 4. Extension instance
  // ===========================================================================

  /**
   * @param {ExtensionEnv} env
   */
  function createExtension(env) {
    const { doc, win } = env;

    /** @type {Map<number, { handle: unknown, interval: boolean }>} */
    const activeTimers = new Map();
    let nextTimerId = 1;

    /** @type {Array<{ target: EventTarget, type: string, handler: EventListener, options: AddEventListenerOptions | undefined }>} */
    const domListeners = [];
    /** @type {Array<{ type: string, callback: () => void }>} */
    const playerListeners = [];
    /** @type {Array<() => void>} */
    const customUnsubscribers = [];
    /** @type {Set<string>} */
    const warnedKeys = new Set();

    /** @type {LruCache<string, { depth: BitDepth }>} */
    const depthCache = new LruCache(LIMITS.cacheCapacity);

    let started = false;
    let disposed = false;
    /** @type {SpicetifyLike | undefined} */
    let spicetify;
    /** @type {HTMLElement | null} */
    let pill = null;
    /** @type {MutationObserver | null} */
    let observer = null;
    /** @type {Node | null} */
    let observedParent = null;
    /** @type {ResizeObserver | null} */
    let resizeObserver = null;
    /** @type {Element | null} */
    let observedResizeTarget = null;

    /** @type {string | null} */
    let currentUri = null;
    let lastRenderKey = "";
    let reconcileTimer = 0;
    /** @type {number[]} */
    let songFollowupTimers = [];
    /** @type {number[]} */
    let navMountTimers = [];

    /** @type {{ uri: string, startedAt: number, pollTimer: number, timedOut: boolean } | null} */
    let activeCheck = null;
    /** @type {{ uri: string, timer: number } | null} */
    let manualRecheck = null;

    /**
     * @param {string} key
     * @param {string} message
     * @param {unknown} [error]
     */
    function warnOnce(key, message, error) {
      if (warnedKeys.has(key) || warnedKeys.size >= 64) return;
      warnedKeys.add(key);
      try {
        if (error === undefined) env.console.warn(`${LOG_PREFIX} ${message}`);
        else env.console.warn(`${LOG_PREFIX} ${message}`, describeError(error));
      } catch {
        // Ignore console errors.
      }
    }

    /**
     * @param {() => void} fn
     * @param {number} delayMs
     * @returns {number}
     */
    function scheduleAfter(fn, delayMs) {
      if (disposed) return 0;
      const id = nextTimerId++;
      const handle = env.timers.setTimeout(() => {
        activeTimers.delete(id);
        if (disposed) return;
        try {
          fn();
        } catch (error) {
          warnOnce("timer-cb", "timer callback failed", error);
        }
      }, Math.max(0, delayMs));
      activeTimers.set(id, { handle, interval: false });
      return id;
    }

    /**
     * @param {() => void} fn
     * @param {number} periodMs
     * @returns {number}
     */
    function scheduleEvery(fn, periodMs) {
      if (disposed) return 0;
      const id = nextTimerId++;
      const handle = env.timers.setInterval(() => {
        if (disposed) return;
        try {
          fn();
        } catch (error) {
          warnOnce("interval-cb", "interval callback failed", error);
        }
      }, periodMs);
      activeTimers.set(id, { handle, interval: true });
      return id;
    }

    /** @param {number} id */
    function cancelTimer(id) {
      if (id === 0) return;
      const entry = activeTimers.get(id);
      if (!entry) return;
      activeTimers.delete(id);
      if (entry.interval) env.timers.clearInterval(entry.handle);
      else env.timers.clearTimeout(entry.handle);
    }

    function cancelAllTimers() {
      for (const id of [...activeTimers.keys()]) cancelTimer(id);
    }

    /**
     * @param {EventTarget} target
     * @param {string} type
     * @param {EventListener} handler
     * @param {AddEventListenerOptions} [options]
     */
    function addDomListener(target, type, handler, options) {
      target.addEventListener(type, handler, options);
      domListeners.push({ target, type, handler, options });
    }

    /** @returns {Snapshot} */
    function takeSnapshot() {
      const sp = spicetify;
      if (!sp) return { uri: null, quality: { kind: "unknown" }, source: null, rawQuality: undefined };
      return readSnapshot(
        [
          { name: "Player.data", read: () => sp.Player.data },
          { name: "PlayerAPI.getState", read: () => sp.Platform?.PlayerAPI?.getState?.() },
          { name: "PlayerAPI._state", read: () => sp.Platform?.PlayerAPI?._state },
        ],
        (name, error) => warnOnce(`state-${name}`, `could not read ${name}; falling back`, error),
      );
    }

    /**
     * Strictly read-only scan of any already-open device panel.
     * Never clicks, opens, or modifies Spotify's DOM.
     * @returns {BitDepth | null}
     */
    function readPassivePanelDepth() {
      try {
        for (const selector of SELECTORS.passiveDevicePanels) {
          const elements = doc.querySelectorAll(selector);
          for (const el of elements) {
            const parsed = extractDepthFromText(el.textContent);
            if (parsed.kind === "depth") return parsed.bits;
          }
        }
      } catch (error) {
        warnOnce("passive-dom", "passive device panel scan failed", error);
      }
      return null;
    }

    function clearSongFollowups() {
      for (const id of songFollowupTimers.splice(0)) cancelTimer(id);
    }

    function clearNavMountTimers() {
      for (const id of navMountTimers.splice(0)) cancelTimer(id);
    }

    function cancelActiveCheck() {
      if (!activeCheck) return;
      cancelTimer(activeCheck.pollTimer);
      activeCheck = null;
    }

    function cancelManualRecheck() {
      if (!manualRecheck) return;
      cancelTimer(manualRecheck.timer);
      manualRecheck = null;
    }

    /** @param {string | null} newUri */
    function onTrackChanged(newUri) {
      currentUri = newUri;
      clearSongFollowups();
      if (activeCheck && activeCheck.uri !== newUri) cancelActiveCheck();
      if (manualRecheck && manualRecheck.uri !== newUri) cancelManualRecheck();
    }

    /**
     * @param {string} uri
     * @param {BitDepth} bits
     */
    function cacheDepthIfLive(uri, bits) {
      const liveUri = takeSnapshot().uri;
      if (liveUri === uri) {
        depthCache.set(uri, { depth: bits });
      }
    }

    /** @param {string} uri */
    function startDepthCheck(uri) {
      if (disposed || activeCheck?.uri === uri) return;
      cancelActiveCheck();
      const startedAt = env.now();
      activeCheck = { uri, startedAt, pollTimer: 0, timedOut: false };

      const poll = () => {
        if (disposed || !activeCheck || activeCheck.uri !== uri) return;
        const snap = takeSnapshot();
        if (snap.uri !== uri) {
          cancelActiveCheck();
          update();
          return;
        }
        if (snap.quality.kind === "lossless" && snap.quality.bits !== null) {
          cacheDepthIfLive(uri, snap.quality.bits);
          cancelActiveCheck();
          update();
          return;
        }
        const passiveBits = readPassivePanelDepth();
        if (passiveBits !== null) {
          cacheDepthIfLive(uri, passiveBits);
          cancelActiveCheck();
          update();
          return;
        }
        if (env.now() - startedAt >= LIMITS.checkTimeoutMs) {
          activeCheck.timedOut = true;
          activeCheck.pollTimer = 0;
          update();
          return;
        }
        activeCheck.pollTimer = scheduleAfter(poll, LIMITS.checkPollMs);
      };

      activeCheck.pollTimer = scheduleAfter(poll, LIMITS.checkPollMs);
    }

    /**
     * @param {Snapshot} snap
     * @returns {DepthState}
     */
    function resolveDepthState(snap) {
      if (snap.quality.kind !== "lossless") return { kind: "unreadable" };
      const uri = snap.uri;

      if (uri !== null && manualRecheck?.uri === uri) {
        return { kind: "checking" };
      }

      if (snap.quality.bits !== null) {
        if (uri !== null) cacheDepthIfLive(uri, snap.quality.bits);
        return { kind: "known", bits: snap.quality.bits };
      }

      if (uri !== null) {
        const cached = depthCache.get(uri);
        if (cached) return { kind: "known", bits: cached.depth };
      }

      const passiveBits = readPassivePanelDepth();
      if (passiveBits !== null) {
        if (uri !== null) cacheDepthIfLive(uri, passiveBits);
        return { kind: "known", bits: passiveBits };
      }

      if (uri !== null) {
        if (activeCheck && activeCheck.uri === uri) {
          return activeCheck.timedOut ? { kind: "unreadable" } : { kind: "checking" };
        }
        startDepthCheck(uri);
        return { kind: "checking" };
      }

      return { kind: "unreadable" };
    }

    function update() {
      if (disposed) return;
      const snap = takeSnapshot();
      if (snap.uri !== currentUri) onTrackChanged(snap.uri);
      if (snap.quality.kind !== "lossless") cancelActiveCheck();
      const depth = resolveDepthState(snap);
      render(describePill(snap.quality, depth));
    }

    // ---- DOM & styling ------------------------------------------------------

    function removeStalePills() {
      for (const el of doc.querySelectorAll(`#${PILL_ID}`)) el.remove();
    }

    /** @returns {HTMLElement} */
    function createPillElement() {
      const el = doc.createElement("div");
      el.id = PILL_ID;
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");
      el.setAttribute("title", "Playback quality - click to re-check");
      const s = el.style;
      s.setProperty("display", "inline-flex");
      s.setProperty("align-items", "center");
      s.setProperty("justify-content", "center");
      s.setProperty("padding", "6px 12px");
      s.setProperty("border-radius", "999px");
      s.setProperty("font-size", "12px");
      s.setProperty("font-weight", "600");
      s.setProperty("line-height", "1.2");
      s.setProperty("letter-spacing", "0.01em");
      s.setProperty("white-space", "nowrap");
      s.setProperty("cursor", "pointer");
      s.setProperty("user-select", "none");
      s.setProperty("pointer-events", "auto");
      s.setProperty("-webkit-app-region", "no-drag");
      s.setProperty("backdrop-filter", "blur(18px) saturate(160%)");
      s.setProperty("-webkit-backdrop-filter", "blur(18px) saturate(160%)");
      s.setProperty("border", "1px solid rgba(255, 255, 255, 0.12)");
      s.setProperty("box-shadow", "0 4px 14px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.16)");
      s.setProperty("transition", "background-color 0.2s, border-color 0.2s, opacity 0.2s");
      s.setProperty("background-color", "rgba(255, 255, 255, 0.05)");
      s.setProperty("color", "var(--spice-text, #ffffff)");
      s.setProperty("opacity", "0.5");
      applyMountLayout(el, "fixed", null);
      el.textContent = "Quality unknown";
      return el;
    }

    /**
     * @param {HTMLElement} el
     * @param {"centered" | "inline" | "fixed"} mode
     * @param {{ leftPx: number } | null} coords
     */
    function applyMountLayout(el, mode, coords) {
      const s = el.style;
      if (mode === "centered" && coords) {
        s.setProperty("position", "absolute");
        s.setProperty("left", `${coords.leftPx}px`);
        s.setProperty("top", "50%");
        s.setProperty("right", "auto");
        s.setProperty("bottom", "auto");
        s.setProperty("transform", "translate(-50%, -50%)");
        s.setProperty("margin", "0");
        s.setProperty("flex-shrink", "0");
        s.setProperty("z-index", "2");
      } else if (mode === "inline") {
        s.setProperty("position", "static");
        s.setProperty("top", "auto");
        s.setProperty("right", "auto");
        s.setProperty("bottom", "auto");
        s.setProperty("left", "auto");
        s.setProperty("transform", "none");
        s.setProperty("margin", "0 6px");
        s.setProperty("flex-shrink", "0");
        s.setProperty("align-self", "center");
        s.setProperty("z-index", "10");
      } else {
        s.setProperty("position", "fixed");
        s.setProperty("top", "12px");
        s.setProperty("right", "16px");
        s.setProperty("bottom", "auto");
        s.setProperty("left", "auto");
        s.setProperty("transform", "none");
        s.setProperty("margin", "0");
        s.setProperty("z-index", "9999");
      }
    }

    /**
     * @param {ReadonlyArray<string>} selectors
     * @returns {Element | null}
     */
    function findFirstElement(selectors) {
      for (const selector of selectors) {
        try {
          for (const el of doc.querySelectorAll(selector)) {
            if (el.id !== PILL_ID && !el.closest(`#${PILL_ID}`)) return el;
          }
        } catch {
          // Ignore invalid selector in older engines.
        }
      }
      return null;
    }

    /**
     * Finds the lowest common ancestor of `a` and `b` (excluding body/html) along with
     * the direct child of that ancestor containing each element.
     * @param {Element} a
     * @param {Element} b
     * @returns {{ lca: Element, aChild: Element, bChild: Element } | null}
     */
    function findCommonContainer(a, b) {
      /** @type {Set<Element>} */
      const ancestorsA = new Set();
      /** @type {Element | null} */
      let cur = a;
      while (cur && cur !== doc.body && cur !== doc.documentElement) {
        ancestorsA.add(cur);
        cur = cur.parentElement;
      }
      /** @type {Element | null} */
      let lca = null;
      cur = b;
      while (cur && cur !== doc.body && cur !== doc.documentElement) {
        if (ancestorsA.has(cur)) {
          lca = cur;
          break;
        }
        cur = cur.parentElement;
      }
      if (!lca || lca === a || lca === b) return null;
      let aChild = a;
      while (aChild.parentElement && aChild.parentElement !== lca) aChild = aChild.parentElement;
      let bChild = b;
      while (bChild.parentElement && bChild.parentElement !== lca) bChild = bChild.parentElement;
      if (aChild.parentElement !== lca || bChild.parentElement !== lca || aChild === bChild) return null;
      return { lca, aChild, bChild };
    }

    /**
     * @param {Element} el
     * @returns {boolean}
     */
    function isAbsolutelyPositioned(el) {
      try {
        return win.getComputedStyle(el).position === "absolute";
      } catch {
        return false;
      }
    }

    /** @returns {Element} */
    function getFallbackParent() {
      const fs = doc.fullscreenElement;
      if (fs && fs !== doc.documentElement && fs !== doc.body && !NON_CONTAINER_TAGS.has(fs.tagName)) {
        return fs;
      }
      return doc.body ?? doc.documentElement;
    }

    /** @returns {{ parent: Element, before: Node | null, mode: "centered" | "inline" | "fixed", coords: { leftPx: number } | null, globalNav: Element | null }} */
    function resolveMountTarget() {
      const fs = doc.fullscreenElement;
      if (fs && fs !== doc.documentElement && fs !== doc.body && !NON_CONTAINER_TAGS.has(fs.tagName)) {
        return { parent: fs, before: null, mode: "fixed", coords: null, globalNav: null };
      }

      const globalNav = findFirstElement(SELECTORS.globalNav);
      const historyContainer = findFirstElement(SELECTORS.historyContainer);
      const searchContainer = findFirstElement(SELECTORS.searchContainer);
      const marketplaceEl = findFirstElement(SELECTORS.marketplace);
      const homeEl = findFirstElement(SELECTORS.home);

      /** @type {Element | null} */
      let homeInSearchChild = null;
      if (searchContainer && homeEl && searchContainer.contains(homeEl)) {
        let cur = homeEl;
        while (cur.parentElement && cur.parentElement !== searchContainer) cur = cur.parentElement;
        if (cur.parentElement === searchContainer) homeInSearchChild = cur;
      }

      if (globalNav && marketplaceEl && homeEl && typeof globalNav.getBoundingClientRect === "function") {
        let navPosition = "static";
        try {
          navPosition = win.getComputedStyle(globalNav).position;
        } catch {
          navPosition = "static";
        }
        if (navPosition !== "static") {
          const navRect = globalNav.getBoundingClientRect();
          const mRect = marketplaceEl.getBoundingClientRect();
          const hRect = homeEl.getBoundingClientRect();
          const inSearchContainer = Boolean(searchContainer && pill && pill.parentElement === searchContainer);
          const effectiveHomeLeft = inSearchContainer && searchContainer ? searchContainer.getBoundingClientRect().left : hRect.left;
          if (mRect.width > 0 && hRect.width > 0 && navRect.width > 0) {
            const mBeforeH = mRect.right <= effectiveHomeLeft;
            const gapLeft = mBeforeH ? mRect.right : hRect.right;
            const gapRight = mBeforeH ? effectiveHomeLeft : mRect.left;
            const gapWidth = gapRight - gapLeft;
            const rawPillWidth = pill && pill.isConnected ? pill.getBoundingClientRect().width : 0;
            const pillWidth = rawPillWidth > 0 ? rawPillWidth : 110;
            if (gapWidth >= pillWidth + 16) {
              const leftPx = Math.round((gapLeft + gapRight) / 2 - navRect.left);
              return { parent: globalNav, before: null, mode: "centered", coords: { leftPx }, globalNav };
            }
          }
        }
      }

      // Narrow/medium Spotify window: avoid overflowing historyButtonsContainer over the
      // absolutely-positioned searchSection; place inline before Home inside searchContainer
      // so flex layout keeps the pill between Marketplace and Home without clipping Search.
      if (searchContainer && homeInSearchChild) {
        return { parent: searchContainer, before: homeInSearchChild, mode: "inline", coords: null, globalNav };
      }

      if (marketplaceEl && homeEl) {
        const pair = findCommonContainer(marketplaceEl, homeEl);
        const searchAbs = pair ? isAbsolutelyPositioned(pair.bChild) || isAbsolutelyPositioned(pair.aChild) : false;
        if (pair && !searchAbs && (!historyContainer || pair.lca !== globalNav)) {
          const mBeforeH = (pair.aChild.compareDocumentPosition(pair.bChild) & 4) !== 0;
          return { parent: pair.lca, before: mBeforeH ? pair.bChild : pair.aChild, mode: "inline", coords: null, globalNav };
        }
        if (historyContainer && historyContainer.contains(marketplaceEl)) {
          return { parent: historyContainer, before: null, mode: "inline", coords: null, globalNav };
        }
      }

      if (marketplaceEl) {
        if (historyContainer && historyContainer.contains(marketplaceEl)) {
          return { parent: historyContainer, before: null, mode: "inline", coords: null, globalNav };
        }
        if (marketplaceEl.parentElement && marketplaceEl.parentElement !== doc.body && marketplaceEl.parentElement !== doc.documentElement) {
          return { parent: marketplaceEl.parentElement, before: marketplaceEl.nextSibling, mode: "inline", coords: null, globalNav };
        }
      }

      if (homeEl) {
        if (historyContainer && globalNav && globalNav.contains(historyContainer) && globalNav.contains(homeEl)) {
          return { parent: historyContainer, before: null, mode: "inline", coords: null, globalNav };
        }
        if (homeEl.parentElement && homeEl.parentElement !== doc.body && homeEl.parentElement !== doc.documentElement) {
          return { parent: homeEl.parentElement, before: homeEl, mode: "inline", coords: null, globalNav };
        }
      }

      if (historyContainer) return { parent: historyContainer, before: null, mode: "inline", coords: null, globalNav };
      if (globalNav) return { parent: globalNav, before: null, mode: "inline", coords: null, globalNav };
      return { parent: getFallbackParent(), before: null, mode: "fixed", coords: null, globalNav: null };
    }

    /** @param {Node} parent */
    function observeParent(parent) {
      if (!observer || observedParent === parent) return;
      observer.disconnect();
      observer.observe(parent, { childList: true });
      observedParent = parent;
    }

    /** @param {Element | null} target */
    function observeResizeTarget(target) {
      if (!resizeObserver || observedResizeTarget === target) return;
      resizeObserver.disconnect();
      observedResizeTarget = target;
      if (target) resizeObserver.observe(target);
    }

    function ensurePillMounted() {
      if (!pill) return;
      const target = resolveMountTarget();
      applyMountLayout(pill, target.mode, target.coords);
      const needsMove =
        target.mode === "centered"
          ? pill.parentNode !== target.parent
          : pill.parentNode !== target.parent || pill.nextSibling !== target.before;
      if (needsMove) {
        target.parent.insertBefore(pill, target.before);
      }
      observeParent(target.parent);
      observeResizeTarget(target.globalNav);
    }

    /** @param {PillView} view */
    function render(view) {
      if (!pill) return;
      const key = `${view.tone}|${view.text}`;
      if (key === lastRenderKey) return;
      lastRenderKey = key;
      pill.textContent = view.text;
      pill.setAttribute("data-tone", view.tone);
      const isLossless = view.tone === "lossless";
      const isUnknown = view.tone === "unknown";
      pill.style.setProperty(
        "background-color",
        isLossless ? "rgba(255, 255, 255, 0.12)" : isUnknown ? "rgba(255, 255, 255, 0.05)" : "rgba(255, 255, 255, 0.08)",
      );
      pill.style.setProperty(
        "border-color",
        isLossless ? "rgba(255, 255, 255, 0.26)" : isUnknown ? "rgba(255, 255, 255, 0.12)" : "rgba(255, 255, 255, 0.16)",
      );
      pill.style.setProperty("color", "var(--spice-text, #ffffff)");
      pill.style.setProperty("opacity", isUnknown ? "0.5" : isLossless ? "1" : "0.9");
      ensurePillMounted();
    }

    function requestReconcile() {
      if (disposed || reconcileTimer !== 0) return;
      reconcileTimer = scheduleAfter(() => {
        reconcileTimer = 0;
        ensurePillMounted();
      }, LIMITS.observerThrottleMs);
    }

    // ---- Events & interaction -----------------------------------------------

    function onSongChange() {
      if (disposed) return;
      clearSongFollowups();
      cancelActiveCheck();
      cancelManualRecheck();
      update();
      for (const delay of SONGCHANGE_FOLLOWUP_DELAYS_MS) {
        songFollowupTimers.push(scheduleAfter(update, delay));
      }
    }

    function onPlayPause() {
      if (disposed) return;
      update();
    }

    function onResizeOrFullscreen() {
      if (disposed) return;
      requestReconcile();
    }

    function onVisibilityChange() {
      if (disposed) return;
      if (!doc.hidden) update();
      requestReconcile();
    }

    /**
     * @param {Snapshot} snap
     * @returns {unknown}
     */
    function buildRedactedReport(snap) {
      /** @type {unknown} */
      let quality;
      try {
        quality = summarizeQuality(snap.rawQuality);
      } catch (error) {
        quality = `[Unreadable: ${describeError(error)}]`;
      }
      const cached = snap.uri !== null ? depthCache.peek(snap.uri) : undefined;
      return redact({
        source: snap.source,
        track: shortUri(snap.uri),
        quality,
        parsed: snap.quality,
        cachedDepth: cached?.depth ?? null,
      });
    }

    function onPillClick() {
      if (disposed) return;
      const snap = takeSnapshot();
      try {
        env.console.log(`${LOG_PREFIX} playback quality:`, buildRedactedReport(snap));
      } catch (error) {
        warnOnce("click-log", "could not log playback quality", error);
      }

      if (snap.uri !== null) {
        depthCache.delete(snap.uri);
        cancelActiveCheck();
        cancelManualRecheck();
        if (snap.quality.kind === "lossless") {
          const targetUri = snap.uri;
          manualRecheck = {
            uri: targetUri,
            timer: scheduleAfter(() => {
              if (manualRecheck?.uri === targetUri) manualRecheck = null;
              update();
            }, LIMITS.manualRecheckDelayMs),
          };
        }
      }

      try {
        spicetify?.showNotification?.("Audio quality: re-checking...");
      } catch (error) {
        warnOnce("notify", "showNotification failed", error);
      }
      update();
    }

    // ---- Lifecycle ----------------------------------------------------------

    function runPreviousCleanup() {
      const previous = win[CLEANUP_KEY];
      if (typeof previous !== "function") return;
      try {
        previous();
      } catch (error) {
        warnOnce("previous-cleanup", "previous cleanup failed", error);
      }
    }

    function subscribePlayerEvents() {
      const sp = spicetify;
      if (!sp) return;
      for (const [type, callback] of /** @type {const} */ ([
        ["songchange", onSongChange],
        ["onplaypause", onPlayPause],
      ])) {
        sp.Player.addEventListener(type, callback);
        playerListeners.push({ type, callback });
      }
      try {
        const events = sp.Platform?.PlayerAPI?.getEvents?.();
        if (events && typeof events.addListener === "function") {
          const onUpdate = () => {
            if (!disposed) update();
          };
          const handle = events.addListener("update", onUpdate);
          customUnsubscribers.push(() => {
            if (typeof handle === "function") handle();
            else if (typeof events.removeListener === "function") events.removeListener("update", onUpdate);
          });
        }
      } catch (error) {
        warnOnce("playerapi-events", "could not subscribe to PlayerAPI events", error);
      }
    }

    function mount() {
      pill = createPillElement();
      addDomListener(pill, "click", onPillClick);
      if (typeof win.MutationObserver === "function") {
        observer = new win.MutationObserver(() => requestReconcile());
      }
      if (typeof win.ResizeObserver === "function") {
        resizeObserver = new win.ResizeObserver(() => requestReconcile());
      }
      ensurePillMounted();
      for (const delay of NAV_MOUNT_RETRY_DELAYS_MS) {
        navMountTimers.push(scheduleAfter(ensurePillMounted, delay));
      }
      addDomListener(win, "resize", onResizeOrFullscreen);
      addDomListener(doc, "fullscreenchange", onResizeOrFullscreen);
      addDomListener(doc, "visibilitychange", onVisibilityChange);
      subscribePlayerEvents();

      scheduleEvery(() => {
        if (doc.hidden) return;
        ensurePillMounted();
        update();
      }, LIMITS.heartbeatMs);

      update();
    }

    /** @param {number} attempt */
    function waitForSpicetify(attempt) {
      if (disposed) return;
      /** @type {SpicetifyLike | undefined} */
      let found;
      try {
        found = env.getSpicetify();
      } catch (error) {
        warnOnce("spicetify-lookup", "Spicetify lookup failed; retrying", error);
      }
      if (found && doc.body) {
        spicetify = found;
        try {
          mount();
        } catch (error) {
          warnOnce("mount", "failed to mount; cleaning up", error);
          cleanup();
        }
        return;
      }
      if (attempt >= LIMITS.spicetifyMaxWaits) {
        warnOnce("no-spicetify", "Spicetify did not become ready; giving up");
        return;
      }
      scheduleAfter(() => waitForSpicetify(attempt + 1), LIMITS.spicetifyWaitMs);
    }

    function start() {
      if (started || disposed) return;
      started = true;
      runPreviousCleanup();
      win[CLEANUP_KEY] = cleanup;
      removeStalePills();
      waitForSpicetify(0);
    }

    function cleanup() {
      if (disposed) return;
      disposed = true;
      cancelActiveCheck();
      cancelManualRecheck();
      clearSongFollowups();
      clearNavMountTimers();
      cancelAllTimers();

      for (const entry of domListeners.splice(0)) {
        try {
          entry.target.removeEventListener(entry.type, entry.handler, entry.options);
        } catch (error) {
          warnOnce("remove-dom", "removeEventListener failed", error);
        }
      }

      for (const { type, callback } of playerListeners.splice(0)) {
        try {
          spicetify?.Player.removeEventListener?.(type, callback);
        } catch (error) {
          warnOnce("remove-player", "Player.removeEventListener failed", error);
        }
      }

      for (const unsub of customUnsubscribers.splice(0)) {
        try {
          unsub();
        } catch (error) {
          warnOnce("unsub-custom", "custom unsubscribe failed", error);
        }
      }

      try {
        observer?.disconnect();
        resizeObserver?.disconnect();
      } catch (error) {
        warnOnce("observer-disconnect", "observer.disconnect failed", error);
      }
      observer = null;
      observedParent = null;
      resizeObserver = null;
      observedResizeTarget = null;

      try {
        pill?.remove();
        pill = null;
        removeStalePills();
      } catch (error) {
        warnOnce("remove-pill", "pill removal failed", error);
      }

      if (win[CLEANUP_KEY] === cleanup) {
        Reflect.deleteProperty(win, CLEANUP_KEY);
      }
      depthCache.clear();
    }

    return {
      start,
      cleanup,
      getState: () => ({
        started,
        disposed,
        pillMounted: pill?.isConnected ?? false,
        pendingTimers: activeTimers.size,
        domListeners: domListeners.length,
        playerListeners: playerListeners.length,
        cacheSize: depthCache.size,
        checking: activeCheck !== null && !activeCheck.timedOut,
      }),
      peekCache: (/** @type {string} */ uri) => depthCache.peek(uri),
    };
  }

  // ===========================================================================
  // 5. Bootstrap & test seam
  // ===========================================================================

  function bootstrap() {
    try {
      createExtension(createDefaultEnv()).start();
    } catch (error) {
      console.warn(`${LOG_PREFIX} failed to start`, describeError(error));
    }
  }

  const internals = Object.freeze({
    PILL_ID,
    LIMITS,
    LruCache,
    parseBitrateLevel,
    parseHifiStatus,
    classifyQuality,
    describePill,
    extractTrackUri,
    extractQualityFields,
    readSnapshot,
    extractDepthFromText,
    redact,
    redactString,
    shortUri,
    summarizeQuality,
    isSensitiveKey,
    getSpicetify,
    createExtension,
    createDefaultEnv,
  });

  if (typeof module === "object" && module !== null && typeof module.exports === "object") {
    module.exports = internals;
  }

  const g = /** @type {HostWindow} */ (globalThis);
  if (g.__AUDIO_QUALITY_TEST_MODE__ === true) {
    g.__audioQualityTestApi = internals;
  } else if (typeof document !== "undefined") {
    bootstrap();
  }
})();
