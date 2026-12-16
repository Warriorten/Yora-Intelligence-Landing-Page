/**
 * Yora — live demo app page (/app).
 *
 * Phase (a): anonymous session (PR #383) + barcode / camera scan / label photo,
 * rendering the two-score result (/v1/score) with explanations. No API key ever
 * lives on the page — the API issues a short-lived, signed session token and
 * enforces all limits server-side.
 *
 * Phase (b) — TODO: real sign-in (Google / Apple / email) exchanged for an authed
 * session token. Until then the 429 sheet points people to hello@yora.health.
 */
(function () {
  "use strict";

  /* ============================ CONFIG ============================ */
  const qs = new URLSearchParams(location.search);
  const HOST = location.hostname;
  const IS_LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(HOST);

  // Dev/staging hosts (and localhost) talk to api-dev; production talks to prod.
  // Production app origin is www.yoraintelligence.com (CORS already allows it);
  // yora.health, if it also serves this page, must be added to CORS_ALLOW_ORIGINS.
  function resolveApiBase() {
    if (IS_LOCAL) return qs.get("api") || "https://api-dev.yoraintelligence.com";
    if (/\b(dev|staging)\b/.test(HOST)) return "https://api-dev.yoraintelligence.com";
    return "https://api.yoraintelligence.com";
  }
  const API_BASE = resolveApiBase();

  // localhost-only: paste an X-API-Key via ?key= to test rendering before the
  // session endpoint lands on dev. NEVER sent from a non-localhost origin.
  const DEV_KEY = IS_LOCAL ? qs.get("key") : null;

  const SESSION_STORE = "yora_app_session_v1";
  const SESSION_TTL_MS = 23 * 60 * 60 * 1000; // refresh a little before the 24h server TTL

  /* ============================ DOM ============================ */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const form = $("[data-search-form]");
  const input = $("[data-barcode]");
  const statusEl = $("[data-status]");
  const lookupsEl = $("[data-lookups]");
  const stagesEl = $("[data-stages]");
  const resultEl = $("[data-result]");
  const photoInput = $("[data-photo-input]");

  /* ============================ Utils ============================ */
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }
  // Only allow http(s) URLs into href/src (values can come from web-search enrichment).
  function safeUrl(u) {
    try {
      const url = new URL(String(u), location.href);
      return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
    } catch (_) {
      return "";
    }
  }
  // Mirror the API's barcode canonicalization: plain digits pass through; retail
  // codes (FNSKU/ASIN, 4–32 letters/digits) are upper-cased.
  function canonBarcode(s) {
    const t = String(s || "").trim();
    if (/^\d+$/.test(t)) return t;
    if (/^[A-Za-z0-9]{4,32}$/.test(t)) return t.toUpperCase();
    return t;
  }

  function ApiError(status, reason) {
    this.status = status;
    this.reason = reason || "error";
  }

  function setStatus(msg, kind) {
    if (!statusEl) return;
    statusEl.hidden = !msg;
    statusEl.textContent = msg || "";
    statusEl.classList.toggle("is-error", kind === "error");
    statusEl.classList.toggle("is-busy", kind === "busy");
  }

  function updateLookups(left) {
    if (!lookupsEl || left == null || Number.isNaN(left)) return;
    lookupsEl.hidden = false;
    lookupsEl.innerHTML = `<strong>${esc(left)}</strong> free ${left === 1 ? "lookup" : "lookups"} left`;
  }

  /* ============================ Session ============================ */
  function readSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_STORE);
      if (!raw) return null;
      const s = JSON.parse(raw);
      if (!s.token || !s.exp || Date.now() > s.exp) return null;
      return s;
    } catch (_) {
      return null;
    }
  }
  function writeSession(s) {
    try {
      sessionStorage.setItem(SESSION_STORE, JSON.stringify(s));
    } catch (_) {
      /* private mode / storage disabled — session stays in memory only */
    }
  }

  let _session = null;

  async function getSession(force) {
    if (DEV_KEY) return { token: null, devKey: DEV_KEY, exp: Date.now() + SESSION_TTL_MS };
    if (!force) {
      _session = _session || readSession();
      if (_session) return _session;
    }
    let res;
    try {
      res = await fetch(`${API_BASE}/v1/session/anonymous`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "app" }),
      });
    } catch (_) {
      // Network/CORS failure (e.g. origin not yet allow-listed on the API).
      throw new ApiError(0, "session_unavailable");
    }
    if (!res.ok) throw new ApiError(res.status, "session_unavailable");
    const data = await res.json();
    _session = {
      token: data.token,
      lookupsLeft: data.lookups_left != null ? data.lookups_left : (data.free_lookups != null ? data.free_lookups : null),
      free: data.free_lookups != null ? data.free_lookups : null,
      exp: Date.now() + SESSION_TTL_MS,
    };
    writeSession(_session);
    updateLookups(_session.lookupsLeft);
    return _session;
  }

  /* ============================ Authed fetch ============================ */
  async function api(path, opts) {
    opts = opts || {};
    const sess = await getSession();
    const headers = Object.assign({}, opts.headers || {});
    if (sess.devKey) headers["X-API-Key"] = sess.devKey;
    else headers["Authorization"] = `Bearer ${sess.token}`;

    const res = await fetch(`${API_BASE}${path}`, Object.assign({}, opts, { headers }));

    // Live free-lookup counter from the response header.
    const left = res.headers.get("X-Free-Lookups-Remaining");
    if (left != null && _session) {
      _session.lookupsLeft = Number(left);
      writeSession(_session);
      updateLookups(_session.lookupsLeft);
    }

    if (res.status === 429) {
      let body = {};
      try { body = await res.clone().json(); } catch (_) { /* ignore */ }
      // FastAPI wraps custom payloads in `detail`: { detail: { reason, limit, message } }.
      const reason = (body.detail && body.detail.reason) || body.reason;
      if (reason === "login_required") {
        openSignIn();
        throw new ApiError(429, "login_required");
      }
      throw new ApiError(429, reason || "rate_limited");
    }
    return res;
  }

  /* ============================ Stages ============================ */
  function showStages(show) {
    if (!stagesEl) return;
    stagesEl.hidden = !show;
    if (show) {
      stagesEl.querySelectorAll("li").forEach((li) => li.classList.remove("is-active", "is-done"));
    }
  }
  function setStage(idx) {
    if (!stagesEl) return;
    stagesEl.querySelectorAll("li").forEach((li) => {
      const i = Number(li.getAttribute("data-stage"));
      li.classList.toggle("is-done", i < idx);
      li.classList.toggle("is-active", i === idx);
    });
  }

  /* ============================ Lookup flow ============================ */
  let _busy = false;

  async function runLookup(raw) {
    if (_busy) return;
    const barcode = canonBarcode(raw);
    if (!barcode) {
      setStatus("Enter a barcode — digits, or a retail code like an FNSKU/ASIN.", "error");
      return;
    }
    if (input) input.value = barcode;
    _busy = true;
    resultEl.hidden = true;
    resultEl.innerHTML = "";
    showStages(true);
    setStage(0);
    setStatus("Looking up " + barcode + " …", "busy");

    try {
      // 1 — identity / composition
      const pRes = await api(`/v1/product/${encodeURIComponent(barcode)}`);
      if (pRes.status === 404) { renderNotFound(barcode); return; }
      if (pRes.status === 400) { setStatus("That doesn't look like a valid barcode.", "error"); showStages(false); return; }
      if (!pRes.ok) throw new ApiError(pRes.status, "product");
      const product = await pRes.json();
      if (product && product.found === false) { renderNotFound(barcode); return; }
      setStage(2);

      // 2 — the two scores (one call returns both regions)
      let score = null;
      try {
        const sRes = await api(`/v1/score/${encodeURIComponent(barcode)}`);
        if (sRes.ok) score = await sRes.json();
      } catch (e) {
        if (e.reason === "login_required") return; // sheet already shown
        /* score optional — fall through and render what we have */
      }
      setStage(3);

      renderResult(barcode, product, score);
      setStatus("", null);
      showStages(false);
    } catch (e) {
      handleError(e);
    } finally {
      _busy = false;
    }
  }

  function handleError(e) {
    showStages(false);
    if (e && e.reason === "login_required") return;
    if (e && e.reason === "session_unavailable") {
      setStatus("The live demo is warming up. Please try again in a moment.", "error");
      return;
    }
    if (e && e.status === 429) {
      setStatus("You've reached the demo limit. Please try again later.", "error");
      return;
    }
    setStatus("Something went wrong. Check your connection and try again.", "error");
  }

  /* ============================ Rendering ============================ */
  let _scoreData = null;
  let _region = "CA";
  let _product = null;
  let _barcode = "";

  function renderNotFound(barcode) {
    showStages(false);
    setStatus("", null);
    _barcode = barcode;
    resultEl.hidden = false;
    resultEl.innerHTML = `<div class="card p-8 app-empty">
      <p class="font-display text-xl text-yora-heading">No product found</p>
      <p class="mt-2">We couldn't resolve <strong>${esc(barcode)}</strong>. Check the digits, or try a label photo.</p>
    </div>`;
  }

  function bandClass(label) {
    const l = String(label || "").toLowerCase();
    if (l === "excellent" || l === "good") return "var(--yora-grass)";
    if (l === "fair" || l === "moderate") return "var(--yora-fair)";
    if (l === "unrated") return "var(--yora-muted)";
    return "var(--yora-poor)";
  }

  function isPlaceholderTitle(t) {
    // Backend sometimes returns a placeholder like "<NOT FOUND>" for unresolved identity.
    return !t || /not\s*found/i.test(t) || /^<.*>$/.test(String(t).trim());
  }
  function productName(p) {
    if (!p) return "";
    const prod = p.product || {};
    const t = prod.title || prod.name || p.title || p.name || "";
    return isPlaceholderTitle(t) ? "" : t;
  }
  function productMeta(p) {
    if (!p) return "";
    const prod = p.product || {};
    const bits = [];
    // product.brand is a string; top-level p.brand is an object { name, ... }.
    const brand = prod.brand || (p.brand && p.brand.name) || p.brand_name;
    const category = prod.category || p.category;
    if (typeof brand === "string" && brand) bits.push(esc(brand));
    if (typeof category === "string" && category) bits.push(esc(category));
    return bits.join(" · ");
  }

  function renderResult(barcode, product, score) {
    _barcode = barcode;
    _product = product || {};
    _scoreData = score && score.scores ? score.scores : null;
    if (_scoreData && !_scoreData[_region]) _region = Object.keys(_scoreData)[0] || "CA";

    const name = productName(product) || ("Product " + barcode);
    const meta = productMeta(product);

    const regionToggle = _scoreData
      ? `<div class="app-region" role="group" aria-label="Region">
          ${["CA", "US"].map((r) => _scoreData[r]
            ? `<button type="button" data-region="${r}" class="${r === _region ? "is-active" : ""}">${r === "CA" ? "Canada" : "USA"}</button>`
            : "").join("")}
        </div>`
      : "";

    resultEl.hidden = false;
    resultEl.innerHTML = `
      <div class="card p-6 sm:p-8">
        <div class="app-result__head">
          <div>
            <p class="app-result__title">${esc(name)}</p>
            <p class="app-result__meta">${meta ? meta + " · " : ""}Barcode ${esc(barcode)}</p>
          </div>
          ${regionToggle}
        </div>
        <div data-score-body>${renderScoreBody()}</div>
        ${renderProductExtras(product)}
      </div>`;

    resultEl.querySelectorAll("[data-region]").forEach((b) => {
      b.addEventListener("click", () => {
        _region = b.getAttribute("data-region");
        const body = $("[data-score-body]", resultEl);
        if (body) body.innerHTML = renderScoreBody();
        resultEl.querySelectorAll("[data-region]").forEach((x) =>
          x.classList.toggle("is-active", x === b));
      });
    });
  }

  function renderScoreBody() {
    if (!_scoreData) {
      return `<div class="app-note">Scores aren't available for this product yet. The product was resolved, but no score was returned.</div>`;
    }
    const d = _scoreData[_region] || {};
    const prod = d.global_score;
    const verif = d.verification || {};
    const regLabel = [d.region, d.regulator].filter(Boolean).map(esc).join(" · ");

    const scores = `<div class="app-scores">
      <div class="app-score app-score--product">
        <p class="app-score__label">Product Score</p>
        <p class="app-score__value">${prod == null ? "–" : esc(prod)}<small> / 100</small></p>
        <p class="app-score__band" style="color:${bandClass(d.global_label)}">${esc(d.global_label || "Unrated")}</p>
        <p class="app-score__sub">Formulation quality${regLabel ? " · " + regLabel : ""}</p>
      </div>
      <div class="app-score app-score--verify">
        <p class="app-score__label">Verification Score</p>
        <p class="app-score__value">${verif.score == null ? "–" : esc(verif.score)}<small> / 100</small></p>
        <p class="app-score__band" style="color:${bandClass(verif.label)}">${esc(verif.label || "—")}</p>
        <p class="app-score__sub">Supporting evidence</p>
      </div>
    </div>`;

    const provisional = d.is_provisional
      ? `<div class="app-note">Provisional — based on ${esc(d.data_confidence || "limited")} data.</div>`
      : "";

    const caps = (d.caps_applied && d.caps_applied.length)
      ? `<div class="app-note">${d.caps_applied.map((c) => esc(c.reason)).join(" · ")}</div>`
      : "";

    const explText = (d.plain_explanation && d.plain_explanation.summary) || d.explanation || "";
    const explanation = explText
      ? `<p class="app-explain">${esc(explText)}</p>`
      : "";

    // How the number adds up (API `score_breakdown`, 1.42.3): one deduction per weighted pillar,
    // the score before limits, the limit that bit (if any) and the final — integers that sum.
    const bd = d.score_breakdown || null;
    const sumRow = (impact, text, cls, strong) =>
      `<div class="app-driver${strong ? " app-sum__total" : ""}"><span class="app-driver__impact app-driver__impact--${cls}">${esc(impact)}</span><span>${text}</span></div>`;
    let breakdown = "";
    if (bd && bd.product && Array.isArray(bd.product.lines)) {
      const pr = bd.product;
      // The technical breakdown in plain words (Andy): each pillar's one-line text from
      // `plain_explanation.pillars` sits under its deduction row.
      const plainByKey = {};
      ((d.plain_explanation && d.plain_explanation.pillars) || []).forEach((p) => { if (p && p.key) plainByKey[p.key] = p.text || ""; });
      const lines = pr.lines.map((l) => {
        const note = plainByKey[l.key] ? `<span class="app-sum__note">${esc(plainByKey[l.key])}</span>` : "";
        return sumRow(l.deduction ? "−" + l.deduction : "0", `${esc(l.name)} <em class="app-sum__meta">${esc(l.score)}/100 · weight ${Math.round((l.weight || 0) * 100)}%</em>${note}`, l.deduction ? "neg" : "pos");
      });
      let limit = "";
      if (pr.limit) {
        const why = (pr.limit.reasons || []).map(esc).join(" ");
        limit = sumRow("−" + pr.limit.deduction, `Limit: cannot score above ${esc(pr.limit.cap)}. <em class="app-sum__meta">${why}</em>`, "cap");
      }
      breakdown += `<div class="app-block"><p class="app-block__h">How the Product Score adds up</p>
        ${sumRow("100", "Starting point", "pos")}${lines.join("")}
        ${pr.limit ? sumRow("= " + pr.before_limits, "Formulation score before limits", "pos", true) : ""}${limit}
        ${sumRow("= " + pr.final, "Product Score", "pos", true)}</div>`;
      if (bd.verification && Array.isArray(bd.verification.lines)) {
        const v = bd.verification;
        breakdown += `<div class="app-block"><p class="app-block__h">How the Verification Score adds up</p>
          ${v.lines.map((l) => sumRow("+" + l.points, `${esc(l.name)} <em class="app-sum__meta">${esc(l.score)}/100 · weight ${Math.round((l.weight || 0) * 100)}%</em>`, "pos")).join("")}
          ${sumRow("= " + v.final, "Verification Score", "pos", true)}</div>`;
      }
    }

    // The ranked reasons. With the breakdown shown, a cap is already explained there, so its
    // row is left out here (its text quotes the additive's rating, e.g. "(-2)", which reads as a
    // deduction and does not add up with the rest).
    const driverRows = (d.top_drivers || []).filter((x) => !(bd && x.kind === "cap"));
    const drivers = driverRows.length
      ? `<div class="app-block"><p class="app-block__h">${bd ? "Main factors" : "Why this score"}</p>${driverRows.map((x) => {
          const cls = x.impact == null ? "cap" : (x.impact < 0 ? "neg" : "pos");
          const txt = x.impact == null ? "CAP" : (x.impact > 0 ? "+" + x.impact : String(x.impact));
          return `<div class="app-driver"><span class="app-driver__impact app-driver__impact--${cls}">${esc(txt)}</span><span>${esc(x.text)}</span></div>`;
        }).join("")}</div>`
      : "";

    const levers = (d.improvement_levers && d.improvement_levers.length)
      ? `<div class="app-block"><p class="app-block__h">What would raise it — model estimate</p>${d.improvement_levers.map((x) =>
          `<div class="app-driver"><span class="app-driver__impact app-driver__impact--pos">+${esc(x.delta)}</span><span>${esc(x.detail)} <em style="color:var(--yora-muted)">→ ${esc(x.would_score)}</em></span></div>`
        ).join("")}</div>`
      : "";

    return scores + provisional + (bd ? "" : caps) + explanation + breakdown + drivers + levers;
  }

  function renderProductExtras(p) {
    if (!p) return "";
    let html = "";

    // Highlights — evidence-graded health claims pulled from per-ingredient benefits.
    const claims = [];
    (Array.isArray(p.benefits) ? p.benefits : []).forEach((b) => {
      const hc = b && b.benefits && Array.isArray(b.benefits.health_claims) ? b.benefits.health_claims : [];
      hc.forEach((c) => { if (c && c.claim) claims.push({ claim: c.claim, ing: b.canonical, grade: c.evidence_grade }); });
    });
    if (claims.length) {
      html += `<div class="app-block"><p class="app-block__h">Highlights</p><ul class="app-list">${
        claims.slice(0, 6).map((c) =>
          `<li class="app-list__item"><span class="app-list__dot app-list__dot--pos"></span><span>${esc(c.claim)}<span class="app-list__meta">${esc(c.ing || "")}${c.grade ? " · evidence " + esc(c.grade) : ""}</span></span></li>`
        ).join("")}</ul></div>`;
    }

    // Flags — product-level risk flags (pregnancy, interactions, etc.).
    const flags = Array.isArray(p.risk_flags) ? p.risk_flags : [];
    if (flags.length) {
      html += `<div class="app-block"><p class="app-block__h">Flags</p><ul class="app-list">${
        flags.slice(0, 6).map((f) => {
          const sevKey = String(f.severity || "").replace(/[^a-z]/gi, "").toLowerCase();
          const sev = f.severity ? ` <span class="app-sev app-sev--${sevKey}">${esc(f.severity)}</span>` : "";
          return `<li class="app-list__item"><span class="app-list__dot app-list__dot--warn"></span><span>${esc(f.label || f.category || "Flag")}: ${esc(f.message || "")}${sev}</span></li>`;
        }).join("")}</ul></div>`;
    }

    // Certifications (if present).
    const certs = Array.isArray(p.certifications) ? p.certifications : [];
    if (certs.length) {
      html += `<div class="app-block"><p class="app-block__h">Certifications</p><div class="app-chip-row">${
        certs.slice(0, 8).map((c) => `<span class="app-tag">${esc(c.name || c.label || c.canonical || c)}</span>`).join("")}</div></div>`;
    }
    return html;
  }

  /* ============================ Camera scan ============================ */
  const scanner = $("[data-scanner]");
  const scannerVideo = $("[data-scanner-video]");
  const scannerGuide = $(".app-scanner__guide", scanner);
  const scannerHint = $("[data-scanner-hint]");
  const scannerClose = $("[data-scanner-close]");
  const scannerActions = $("[data-scanner-actions]");
  const scannerCameraWrap = $("[data-scanner-camera-wrap]");
  const scannerCamera = $("[data-scanner-camera]");
  const scannerStages = scanner
    ? Array.from(scanner.querySelectorAll("[data-scanner-stage]"))
    : [];
  const ZXING_WASM_URL = "js/vendor/zxing-wasm-reader-3.1.9.js";
  const ZXING_WASM_ASSET = "js/vendor/zxing-reader-3.1.9.wasm";
  const SCAN_INTERVAL_MS = 140;
  const SCAN_TIMEOUT_MS = 15000;
  const CONFIRM_WINDOW_MS = 2000;
  const CAPTURE_MAX_WIDTH = 1200;
  // EAN-8 is left out on purpose: supplements carry UPC-A or EAN-13, and the decoder
  // kept finding a checksum-valid 8-digit code inside a longer barcode.
  const READER_OPTIONS = {
    formats: ["EAN13", "UPCA", "UPCE", "Code128"],
    tryHarder: true,
    tryRotate: true,
    tryInvert: true,
    tryDownscale: true,
    maxNumberOfSymbols: 1,
    minLineCount: 2,
    validateOptionalChecksum: false,
    returnErrors: false,
  };
  const scanCanvas = document.createElement("canvas");
  const scanContext = scanCanvas.getContext("2d", { willReadFrequently: true });

  let _stream = null;
  let _decoderReady = null;
  let _openingScanner = false;
  let _scanning = false;
  let _scanGen = 0;
  let _scanTimer = null;
  let _scanTimeout = null;
  let _confirmTimer = null;
  let _frameInFlight = false;
  let _frameId = 0;
  let _frameStartedAt = 0;
  let _decodeErrors = 0;
  let _candidateKey = "";
  let _candidateCount = 0;
  let _candidateAt = 0;
  let _selectedCameraId = "";
  let _scannerReturnFocus = null;

  // ZXing reports UPC-A as EAN-13 with a leading zero.
  function normalizeScannedCode(raw) {
    const value = String(raw || "").replace(/\s+/g, "");
    return /^0\d{12}$/.test(value) ? value.slice(1) : value;
  }

  // Short formats false-positive more easily under a steady camera; require an extra match.
  function requiredConfirmReads(result, value) {
    const format = String((result && result.format) || "")
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
    if (format === "EAN8" || format === "UPCE") return 3;
    if (/^\d{6,8}$/.test(value)) return 3;
    return 2;
  }

  function setScannerStage(name) {
    const activeIndex = scannerStages.findIndex(
      (item) => item.getAttribute("data-scanner-stage") === name
    );
    scannerStages.forEach((item, index) => {
      item.classList.toggle("is-active", activeIndex >= 0 && index === activeIndex);
      item.classList.toggle("is-done", name === "done" || (activeIndex >= 0 && index < activeIndex));
    });
  }

  function setScannerHint(message) {
    if (scannerHint) scannerHint.textContent = message;
  }

  function showScannerActions(show) {
    if (scannerActions) scannerActions.hidden = !show;
  }

  function showScanner() {
    if (!scanner) return;
    if (scanner.hidden) _scannerReturnFocus = document.activeElement;
    scanner.hidden = false;
    scanner.setAttribute("aria-hidden", "false");
    scannerClose?.focus({ preventScroll: true });
  }

  function clearScannerTimers() {
    if (_scanTimer) clearTimeout(_scanTimer);
    if (_scanTimeout) clearTimeout(_scanTimeout);
    if (_confirmTimer) clearTimeout(_confirmTimer);
    _scanTimer = null;
    _scanTimeout = null;
    _confirmTimer = null;
  }

  function stopScannerSession() {
    _openingScanner = false;
    _scanning = false;
    clearScannerTimers();
    _frameInFlight = false;
    _frameId++;
    const stream = _stream || (scannerVideo && scannerVideo.srcObject);
    if (stream && stream.getTracks) stream.getTracks().forEach((track) => track.stop());
    _stream = null;
    if (scannerVideo) {
      scannerVideo.pause();
      scannerVideo.srcObject = null;
    }
  }

  function resetCandidate() {
    _candidateKey = "";
    _candidateCount = 0;
    _candidateAt = 0;
  }

  function ensureDecoder() {
    if (window.ZXingWASM && window.ZXingWASM.readBarcodes && _decoderReady) return _decoderReady;
    if (_decoderReady) return _decoderReady;

    _decoderReady = (async () => {
      if (!(window.ZXingWASM && window.ZXingWASM.prepareZXingModule)) {
        await new Promise((resolve, reject) => {
          const existing = document.querySelector(`script[src="${ZXING_WASM_URL}"]`);
          if (existing && window.ZXingWASM) {
            resolve();
            return;
          }
          const script = document.createElement("script");
          const timeout = setTimeout(() => {
            script.remove();
            reject(new Error("Barcode reader timed out while loading"));
          }, 45000);
          script.src = ZXING_WASM_URL;
          script.async = true;
          script.onload = () => {
            clearTimeout(timeout);
            if (window.ZXingWASM) resolve();
            else reject(new Error("Barcode reader unavailable"));
          };
          script.onerror = () => {
            clearTimeout(timeout);
            reject(new Error("Barcode reader failed to load"));
          };
          document.head.appendChild(script);
        });
      }

      await window.ZXingWASM.prepareZXingModule({
        overrides: {
          locateFile(path, prefix) {
            if (path.endsWith(".wasm")) {
              return new URL(ZXING_WASM_ASSET, location.href).href;
            }
            return prefix + path;
          },
        },
        fireImmediately: true,
      });
      return window.ZXingWASM;
    })().catch((error) => {
      _decoderReady = null;
      throw error;
    });

    return _decoderReady;
  }

  async function tuneCameraTrack(track) {
    if (!track || !track.applyConstraints || !track.getCapabilities) return;
    try {
      const capabilities = track.getCapabilities();
      const settings = track.getSettings ? track.getSettings() : {};
      const tuning = {};
      if (
        Array.isArray(capabilities.focusMode) &&
        capabilities.focusMode.includes("continuous")
      ) {
        tuning.focusMode = "continuous";
      }
      if (
        capabilities.zoom &&
        typeof capabilities.zoom.min === "number" &&
        typeof capabilities.zoom.max === "number" &&
        capabilities.zoom.max > capabilities.zoom.min
      ) {
        const preferredZoom = Math.min(capabilities.zoom.max, Math.max(capabilities.zoom.min, 1.4));
        if (Math.abs(preferredZoom - (settings.zoom || 1)) > 0.05) {
          tuning.zoom = preferredZoom;
        }
      }
      if (Object.keys(tuning).length) {
        await track.applyConstraints({ advanced: [tuning] });
      }
    } catch (_) {
      // iOS exposes some camera capabilities that it will not accept as constraints.
    }
  }

  async function startCamera(gen) {
    const video = {
      width: { ideal: 1920 },
      height: { ideal: 1080 },
      frameRate: { ideal: 30 },
    };
    if (_selectedCameraId) video.deviceId = { exact: _selectedCameraId };
    else video.facingMode = { ideal: "environment" };

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
    } catch (error) {
      if (
        !_selectedCameraId ||
        !["NotFoundError", "OverconstrainedError"].includes(error && error.name)
      ) {
        throw error;
      }
      _selectedCameraId = "";
      delete video.deviceId;
      video.facingMode = { ideal: "environment" };
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
    }
    if (gen !== _scanGen) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error("Scanner stopped");
    }

    _stream = stream;
    scannerVideo.srcObject = stream;
    scannerVideo.setAttribute("playsinline", "");
    scannerVideo.setAttribute("webkit-playsinline", "");
    scannerVideo.muted = true;
    await scannerVideo.play();
    if (gen !== _scanGen) throw new Error("Scanner stopped");
    await tuneCameraTrack(stream.getVideoTracks()[0]);
    return stream;
  }

  async function populateCameraOptions(gen) {
    if (!scannerCamera || !scannerCameraWrap || !navigator.mediaDevices.enumerateDevices) return;
    try {
      const devices = (await navigator.mediaDevices.enumerateDevices())
        .filter((device) => device.kind === "videoinput");
      if (gen !== _scanGen || devices.length < 2) {
        scannerCameraWrap.hidden = true;
        return;
      }
      const settings = _stream?.getVideoTracks?.()[0]?.getSettings?.() || {};
      scannerCamera.innerHTML = "";
      devices.forEach((device, index) => {
        const option = document.createElement("option");
        option.value = device.deviceId;
        option.textContent = device.label || `Camera ${index + 1}`;
        option.selected = device.deviceId === settings.deviceId;
        scannerCamera.appendChild(option);
      });
      scannerCameraWrap.hidden = false;
    } catch (_) {
      scannerCameraWrap.hidden = true;
    }
  }

  function captureScanFrame() {
    if (
      !scanContext ||
      !scannerVideo ||
      !scannerGuide ||
      scannerVideo.readyState < 2 ||
      !scannerVideo.videoWidth ||
      !scannerVideo.videoHeight
    ) {
      return null;
    }

    const videoRect = scannerVideo.getBoundingClientRect();
    const guideRect = scannerGuide.getBoundingClientRect();
    if (!videoRect.width || !videoRect.height || !guideRect.width || !guideRect.height) return null;

    const sourceWidth = scannerVideo.videoWidth;
    const sourceHeight = scannerVideo.videoHeight;
    const coverScale = Math.max(videoRect.width / sourceWidth, videoRect.height / sourceHeight);
    const hiddenX = (sourceWidth * coverScale - videoRect.width) / 2;
    const hiddenY = (sourceHeight * coverScale - videoRect.height) / 2;

    // Expand the crop a little past the guide so quiet zones stay in frame.
    const padX = guideRect.width * 0.08;
    const padY = guideRect.height * 0.12;
    const sourceLeft = Math.max(0, (guideRect.left - padX - videoRect.left + hiddenX) / coverScale);
    const sourceTop = Math.max(0, (guideRect.top - padY - videoRect.top + hiddenY) / coverScale);
    const sourceRight = Math.min(
      sourceWidth,
      (guideRect.right + padX - videoRect.left + hiddenX) / coverScale
    );
    const sourceBottom = Math.min(
      sourceHeight,
      (guideRect.bottom + padY - videoRect.top + hiddenY) / coverScale
    );
    const cropWidth = sourceRight - sourceLeft;
    const cropHeight = sourceBottom - sourceTop;
    if (cropWidth < 2 || cropHeight < 2) return null;

    const scale = Math.min(1, CAPTURE_MAX_WIDTH / cropWidth);
    const outputWidth = Math.max(2, Math.round(cropWidth * scale));
    const outputHeight = Math.max(2, Math.round(cropHeight * scale));
    if (scanCanvas.width !== outputWidth) scanCanvas.width = outputWidth;
    if (scanCanvas.height !== outputHeight) scanCanvas.height = outputHeight;
    scanContext.drawImage(
      scannerVideo,
      sourceLeft,
      sourceTop,
      cropWidth,
      cropHeight,
      0,
      0,
      outputWidth,
      outputHeight
    );
    return scanContext.getImageData(0, 0, outputWidth, outputHeight);
  }

  function scheduleScan(gen, delay = 0) {
    if (gen !== _scanGen || !_scanning) return;
    if (_scanTimer) clearTimeout(_scanTimer);
    _scanTimer = setTimeout(() => {
      scanFrame(gen).catch(() => {
        /* handled inside scanFrame */
      });
    }, delay);
  }

  async function scanFrame(gen) {
    if (gen !== _scanGen || !_scanning || _frameInFlight) return;
    const image = captureScanFrame();
    if (!image) {
      scheduleScan(gen, SCAN_INTERVAL_MS);
      return;
    }
    _frameInFlight = true;
    const id = ++_frameId;
    _frameStartedAt = performance.now();
    try {
      const zx = await ensureDecoder();
      if (gen !== _scanGen || !_scanning || id !== _frameId) return;
      const results = await zx.readBarcodes(image, READER_OPTIONS);
      if (gen !== _scanGen || !_scanning || id !== _frameId) return;
      _decodeErrors = 0;
      const result = (results || []).find((item) => item && item.isValid && item.text);
      if (result) {
        confirmCandidate(result, gen);
        if (!_scanning) return;
      } else if (_candidateKey && performance.now() - _candidateAt > CONFIRM_WINDOW_MS) {
        resetCandidate();
        setScannerStage("find");
        setScannerHint("Finding barcode — fill the box and keep the label sharp.");
      }
    } catch (_) {
      _decodeErrors++;
      if (_decodeErrors >= 3) {
        scannerFailure("The barcode reader stopped. Retry the scan or use a photo.", gen);
        return;
      }
    } finally {
      if (id === _frameId) _frameInFlight = false;
    }

    if (gen === _scanGen && _scanning) {
      const elapsed = performance.now() - _frameStartedAt;
      scheduleScan(gen, Math.max(0, SCAN_INTERVAL_MS - elapsed));
    }
  }

  function confirmCandidate(result, gen) {
    const value = normalizeScannedCode(result.text);
    if (!value) return;
    const needed = requiredConfirmReads(result, value);
    const now = performance.now();
    const key = value;
    if (_candidateKey === key && now - _candidateAt <= CONFIRM_WINDOW_MS) {
      _candidateCount++;
    } else {
      _candidateKey = key;
      _candidateCount = 1;
    }
    _candidateAt = now;
    setScannerStage("confirm");

    if (_candidateCount < needed) {
      setScannerHint(
        `Barcode found: ${value}. Hold steady to confirm (${_candidateCount} of ${needed}).`
      );
      return;
    }

    _scanning = false;
    clearScannerTimers();
    setScannerStage("done");
    setScannerHint(`Confirmed: ${value}`);
    _confirmTimer = setTimeout(() => {
      if (gen !== _scanGen) return;
      closeScanner();
      runLookup(value);
    }, 350);
  }

  function startScanTimeout(gen) {
    if (_scanTimeout) clearTimeout(_scanTimeout);
    _scanTimeout = setTimeout(() => {
      if (gen !== _scanGen || !_scanning) return;
      _scanning = false;
      if (_scanTimer) clearTimeout(_scanTimer);
      setScannerStage("find");
      setScannerHint("Still not seeing it. Move a little farther away, avoid glare, then retry.");
      showScannerActions(true);
    }, SCAN_TIMEOUT_MS);
  }

  function retryScanner() {
    if (!scanner || scanner.hidden) return;
    const track = _stream?.getVideoTracks?.()[0];
    if (!track || track.readyState !== "live") {
      _scanGen++;
      stopScannerSession();
      openScanner();
      return;
    }
    resetCandidate();
    _decodeErrors = 0;
    _scanning = true;
    showScannerActions(false);
    setScannerStage("find");
    setScannerHint("Finding barcode — fill the box and keep the label sharp.");
    startScanTimeout(_scanGen);
    scheduleScan(_scanGen);
  }

  function scannerFailure(message, gen) {
    if (gen !== _scanGen) return;
    _scanning = false;
    clearScannerTimers();
    _frameInFlight = false;
    _frameId++;
    setScannerStage("find");
    setScannerHint(message);
    showScannerActions(true);
  }

  function scannerStartupErrorMessage(error) {
    const name = error && error.name;
    const message = String((error && error.message) || error || "");
    if (name === "NotAllowedError" || name === "SecurityError") {
      return "Camera access was denied. Allow camera access in Safari settings, then retry.";
    }
    if (name === "NotFoundError" || name === "OverconstrainedError") {
      return "No compatible rear camera was found. Choose another camera or use a photo.";
    }
    if (name === "NotReadableError" || name === "AbortError") {
      return "The camera is busy. Close other camera apps, then retry.";
    }
    if (/barcode reader|decoder|webassembly|wasm|timed out/i.test(message)) {
      return "The barcode reader could not load. Wait a moment, then retry.";
    }
    return "The scanner couldn't start. Retry or use a photo.";
  }

  async function openScanner() {
    if (!scanner || !scannerVideo || _openingScanner || _scanning) return;
    const gen = ++_scanGen;
    stopScannerSession();
    _openingScanner = true;
    resetCandidate();
    _decodeErrors = 0;
    showScanner();
    showScannerActions(false);
    if (scannerCameraWrap) scannerCameraWrap.hidden = true;
    setScannerStage("camera");
    setScannerHint("Starting camera and barcode reader …");

    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      _openingScanner = false;
      setScannerHint("Live scanning needs camera access over HTTPS.");
      showScannerActions(true);
      return;
    }

    try {
      // Camera first so the preview opens immediately; decoder can finish loading after.
      await startCamera(gen);
      if (gen !== _scanGen || scanner.hidden) return;
      setScannerHint("Loading barcode reader …");
      await ensureDecoder();
      if (gen !== _scanGen || scanner.hidden) return;
      _openingScanner = false;
      _scanning = true;
      setScannerStage("find");
      setScannerHint("Finding barcode — fill the box and keep the label sharp.");
      startScanTimeout(gen);
      scheduleScan(gen);
      populateCameraOptions(gen);
    } catch (error) {
      if (gen !== _scanGen) return;
      _scanGen++;
      stopScannerSession();
      setScannerStage("camera");
      setScannerHint(scannerStartupErrorMessage(error));
      showScannerActions(true);
    }
  }

  function closeScanner() {
    const wasOpen = Boolean(scanner && !scanner.hidden);
    _scanGen++;
    stopScannerSession();
    if (scanner) { scanner.hidden = true; scanner.setAttribute("aria-hidden", "true"); }
    if (wasOpen && _scannerReturnFocus && typeof _scannerReturnFocus.focus === "function") {
      _scannerReturnFocus.focus({ preventScroll: true });
    }
    _scannerReturnFocus = null;
  }

  /* ============================ Label photo (/v1/resolve) ============================ */
  async function handlePhoto(file) {
    if (!file || !file.type.startsWith("image/")) return;
    if (_busy) return;
    _busy = true;
    showStages(true);
    setStage(0);
    setStatus("Reading the label photo …", "busy");
    try {
      const b64 = await fileToBase64(file);
      const res = await api(`/v1/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image_base64: b64 }),
      });
      if (!res.ok) throw new ApiError(res.status, "resolve");
      const data = await res.json();
      const barcode = effectiveBarcode(data);
      if (!barcode) {
        setStatus("Couldn't read a barcode from that photo. Try again or type it in.", "error");
        showStages(false);
        return;
      }
      _busy = false;
      runLookup(barcode);
    } catch (e) {
      _busy = false;
      handleError(e);
    }
  }

  // /v1/resolve returns barcode as { effective, scanned, from_image }, not a string.
  function effectiveBarcode(data) {
    if (!data) return "";
    const b = data.barcode;
    if (typeof b === "string" && b) return b;
    if (b && typeof b === "object") return b.effective || b.scanned || "";
    const pb = data.product && data.product.barcode;
    if (typeof pb === "string") return pb;
    if (pb && typeof pb === "object") return pb.effective || "";
    return "";
  }

  // FileReader → data: URL (allowed by prod CSP img-src). blob: URLs are not.
  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onerror = reject;
      fr.onload = () => {
        const dataUrl = String(fr.result);
        const img = new Image();
        img.onload = () => {
          const MAX = 1600;
          const scale = Math.min(1, MAX / Math.max(img.width, img.height));
          if (scale === 1) {
            resolve(dataUrl.split(",", 2)[1]);
            return;
          }
          const cv = document.createElement("canvas");
          cv.width = Math.round(img.width * scale);
          cv.height = Math.round(img.height * scale);
          cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
          resolve(cv.toDataURL("image/jpeg", 0.92).split(",", 2)[1]);
        };
        img.onerror = reject;
        img.src = dataUrl;
      };
      fr.readAsDataURL(file);
    });
  }

  /* ============================ Sign-in sheet (Phase b stub) ============================ */
  const signin = $("[data-signin]");

  function openSignIn() {
    if (!signin) return;
    signin.hidden = false;
    signin.setAttribute("aria-hidden", "false");
  }
  function closeSignIn() {
    if (!signin) return;
    signin.hidden = true;
    signin.setAttribute("aria-hidden", "true");
  }

  /* ============================ Wiring ============================ */
  form?.addEventListener("submit", (e) => {
    e.preventDefault();
    runLookup(input ? input.value : "");
  });

  document.querySelectorAll("[data-example]").forEach((chip) => {
    chip.addEventListener("click", () => runLookup(chip.getAttribute("data-example")));
  });

  $("[data-scan-btn]")?.addEventListener("click", openScanner);
  $("[data-scanner-close]")?.addEventListener("click", closeScanner);
  $("[data-scanner-retry]")?.addEventListener("click", retryScanner);
  $("[data-scanner-photo]")?.addEventListener("click", () => {
    closeScanner();
    photoInput?.click();
  });
  scannerCamera?.addEventListener("change", () => {
    _selectedCameraId = scannerCamera.value;
    _scanGen++;
    stopScannerSession();
    openScanner();
  });
  photoInput?.addEventListener("change", (e) => handlePhoto(e.target.files && e.target.files[0]));

  $("[data-signin-close]")?.addEventListener("click", closeSignIn);

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { closeScanner(); closeSignIn(); }
    if (e.key === "Tab" && scanner && !scanner.hidden) {
      const focusable = Array.from(
        scanner.querySelectorAll("button:not([disabled]), select:not([disabled])")
      ).filter((element) => element.offsetParent !== null);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });
  [scanner, signin].forEach((ov) => {
    ov?.addEventListener("click", (e) => { if (e.target === ov) { closeScanner(); closeSignIn(); } });
  });

  // Warm up the anonymous session on load so the first lookup is instant and the
  // free-lookup counter shows immediately. Failure here is non-fatal.
  getSession().catch(() => { /* shown on first lookup attempt */ });

  // Warm the barcode decoder in the background so Scan opens faster on mobile.
  const preloadDecoder = () => { ensureDecoder().catch(() => { /* first Scan will retry */ }); };
  if ("requestIdleCallback" in window) requestIdleCallback(preloadDecoder, { timeout: 2500 });
  else setTimeout(preloadDecoder, 800);

  const startBarcode = qs.get("barcode");
  if (startBarcode) runLookup(startBarcode);
})();
