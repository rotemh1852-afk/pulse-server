/**
 * PULSE Stock Server v3.1
 * - סריקה אוטומטית של פריצות כל 3 דקות בשעות מסחר ארה"ב + התראת טלגרם/מייל
 * - שמירת מצב לקובץ JSON, טוקן אבטחה אופציונלי לכתיבה (PULSE_TOKEN)
 * - חדשות: Finviz + Yahoo Finance
 * - נתוני מחיר: Yahoo Finance API (1m, 5m, 1d intervals)
 * - התראות: אימייל על חדשות חזקות + MA Stack alignment
 *
 * הרצה:
 *   GMAIL_USER=x@gmail.com GMAIL_PASS=xxxx ALERT_TO=y@mail.com node server.js
 */

const http  = require("http");
const https = require("https");
const net   = require("net");
const tls   = require("tls");
const url   = require("url");
const fs    = require("fs");
const zlib  = require("zlib");
const path  = require("path");

const PORT = process.env.PORT || 3001;
const BUILD = "2026-12-29-options-walls";

const CONFIG = {
  gmail:    { user: process.env.GMAIL_USER || "", pass: process.env.GMAIL_PASS || "" },
  alertTo:  process.env.ALERT_TO   || "",
  watchlist: (process.env.WATCHLIST || "MRVL,INTC,HOOD,AAOI,SPCX,GMM,ASTS").split(",").map(s => s.trim()),
  pollIntervalMs: 60 * 1000, // בדיקה כל דקה
  scanIntervalMs: parseInt(process.env.SCAN_INTERVAL_MS || "180000", 10), // סריקת פריצות כל 3 דקות
  telegram: { token: process.env.TELEGRAM_BOT_TOKEN || "", chatId: process.env.TELEGRAM_CHAT_ID || "" },
  pulseToken: process.env.PULSE_TOKEN || "",
  finnhubKey: process.env.FINNHUB_API_KEY || "",
  corsOrigin: process.env.CORS_ORIGIN || "",
  stateFile: process.env.PULSE_STATE_FILE || path.join(__dirname, "pulse-state.json"),
  seenCandidates: { date: "", tickers: [] }, // מועמדות שכבר דווחו היום (ET)
  lastScan: null, // { at, count, newTickers }
  strongBull: /\b(surge|soar|skyrocket|smash|beat|record high|all[- ]time high|rally|upgrade|outperform|strong buy|blowout)\b/i,
  strongBear: /\b(crash|plunge|collapse|plummet|tank|miss|loss|layoff|recall|downgrade|investigation|lawsuit|bankrupt|halt|warning)\b/i,
  // MA stack alert configs per ticker: { periods:[5,9,20], lastFired: null }
  maConfigs: {},
  // יומן מעקב אחר מועמדות פריצה — לבדיקת ביצועים בפועל (paper tracking, לא מסחר אמיתי)
  journal: [], // { id, ticker, company, addedDate, addedPrice, distFromHighPct, volRatio, change,
               //   day1: {date, open, gapPct} | null,
               //   day3: {date, close, pct} | null,
               //   day5: {date, close, pct} | null,
               //   status: "open" | "tracking" | "complete" }
};

const sentEarningsAlerts = new Set(); // "TICKER|YYYY-MM-DD" שכבר נשלחה עליהם התראת דוח

// ─── DIAGNOSTICS (גלויה ב-/alerts/config וב-/screener/status, בלי סודות) ─────
const DIAG = {
  build: BUILD,
  startedAt: new Date().toISOString(),
  lastPollAt: null, lastPollFinishedAt: null, lastPollPerTicker: {}, lastPollError: null,
  lastScanError: null,
  lastTelegramSuccessAt: null, lastTelegramErrorAt: null, lastTelegramError: null,
  keepAlive: { configured: !!process.env.RENDER_EXTERNAL_URL, lastAt: null, lastStatus: null, lastError: null },
};
function diagError(e) {
  let msg = String(e?.message || e || "unknown error");
  for (const secret of [CONFIG.telegram.token, CONFIG.pulseToken, CONFIG.finnhubKey, CONFIG.gmail.pass]) {
    if (secret) msg = msg.split(secret).join("***");
  }
  return msg.slice(0, 300);
}

// ─── STATE PERSISTENCE ────────────────────────────────────────────────────────
// שומר יומן, הגדרות ומועמדות שנראו לקובץ JSON כדי ש-restart לא ימחק הכול.
// סיסמת Gmail לא נשמרת לדיסק — להגדיר ב-env (GMAIL_PASS) ב-Render.
let saveTimer = null;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const data = {
        journal: CONFIG.journal,
        watchlist: CONFIG.watchlist,
        alertTo: CONFIG.alertTo,
        maConfigs: CONFIG.maConfigs,
        seenCandidates: CONFIG.seenCandidates,
        lastScan: CONFIG.lastScan,
        sentNewsAlerts: Object.fromEntries([...sentNewsAlerts].map(([k, v]) => [k, [...v].slice(-200)])),
        maStackState: Object.fromEntries(maStackState),
        sentEarningsAlerts: [...sentEarningsAlerts].slice(-100),
      };
      const tmp = CONFIG.stateFile + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, CONFIG.stateFile);
    } catch (e) { console.error("[STATE] save failed:", e.message); }
  }, 300);
}
function loadState() {
  try {
    if (!fs.existsSync(CONFIG.stateFile)) return;
    const data = JSON.parse(fs.readFileSync(CONFIG.stateFile, "utf8"));
    if (Array.isArray(data.journal)) CONFIG.journal = data.journal;
    if (Array.isArray(data.watchlist) && data.watchlist.length) CONFIG.watchlist = data.watchlist;
    if (data.alertTo && !CONFIG.alertTo) CONFIG.alertTo = data.alertTo;
    if (data.maConfigs) CONFIG.maConfigs = data.maConfigs;
    if (data.seenCandidates) CONFIG.seenCandidates = data.seenCandidates;
    if (data.lastScan) CONFIG.lastScan = data.lastScan;
    if (data.sentNewsAlerts) for (const [k, v] of Object.entries(data.sentNewsAlerts)) sentNewsAlerts.set(k, new Set(v));
    if (data.maStackState) for (const [k, v] of Object.entries(data.maStackState)) maStackState.set(k, v);
    if (Array.isArray(data.sentEarningsAlerts)) for (const k of data.sentEarningsAlerts) sentEarningsAlerts.add(k);
    console.log(`[STATE] loaded ${CONFIG.journal.length} journal entries from ${CONFIG.stateFile}`);
  } catch (e) { console.error("[STATE] load failed:", e.message); }
}

// ─── TELEGRAM ─────────────────────────────────────────────────────────────────
function httpsPostJson(targetUrl, payload) {
  return new Promise((resolve, reject) => {
    const parsed = url.parse(targetUrl);
    const body = JSON.stringify(payload);
    const req = https.request({
      hostname: parsed.hostname, path: parsed.path, method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, (res) => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.setTimeout(12000, () => { req.destroy(); reject(new Error("Timeout")); });
    req.end(body);
  });
}
async function sendTelegram(text) {
  try {
    if (!CONFIG.telegram.token || !CONFIG.telegram.chatId) throw new Error("Telegram not configured");
    const res = await httpsPostJson(
      `https://api.telegram.org/bot${CONFIG.telegram.token}/sendMessage`,
      { chat_id: CONFIG.telegram.chatId, text, disable_web_page_preview: true });
    if (res.status !== 200) throw new Error(`Telegram ${res.status}: ${res.body.slice(0, 200)}`);
    DIAG.lastTelegramSuccessAt = new Date().toISOString();
    DIAG.lastTelegramError = null;
  } catch (e) {
    DIAG.lastTelegramErrorAt = new Date().toISOString();
    DIAG.lastTelegramError = diagError(e);
    throw e;
  }
}

// ─── HTTPS HELPER ─────────────────────────────────────────────────────────────
function httpsGet(targetUrl, headers = {}, depth = 0) {
  return new Promise((resolve, reject) => {
    const parsed = url.parse(targetUrl);
    const lib = parsed.protocol === "http:" ? http : https;
    const req = lib.request({
      hostname: parsed.hostname,
      port: parsed.port || undefined,
      path: parsed.path,
      method: "GET",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept-Encoding": "gzip, deflate, br",
        "Cache-Control": "no-cache",
        ...headers,
      },
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && depth < 5) {
        res.resume();
        resolve(httpsGet(url.resolve(targetUrl, res.headers.location), headers, depth + 1));
        return;
      }
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        let buf = Buffer.concat(chunks);
        try {
          const enc = (res.headers["content-encoding"] || "").toLowerCase();
          if (enc.includes("gzip")) buf = zlib.gunzipSync(buf);
          else if (enc.includes("deflate")) buf = zlib.inflateSync(buf);
          else if (enc.includes("br")) buf = zlib.brotliDecompressSync(buf);
        } catch { /* משאירים כמו שהוא; הפרסר ייכשל עם שגיאה גלויה */ }
        resolve({ status: res.statusCode, body: buf.toString() });
      });
    });
    req.on("error", reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error("Timeout")); });
    req.end();
  });
}

// ─── EARNINGS ALERTS — התראת טלגרם יום לפני דוח של מניה ברשימת המעקב ─────────
// מקורות (לפי סדר): Finnhub אם יש FINNHUB_API_KEY, אחרת Nasdaq calendar API,
// ובגיבוי עמוד הציטוט של Finviz. בדיקה בהפעלה וכל 6 שעות; התראה אחת לכל
// מניה+תאריך (dedup נשמר ב-state).
function etDateStr(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
async function earningsFromFinnhub(from, to) {
  const res = await httpsGet(`https://finnhub.io/api/v1/calendar/earnings?from=${from}&to=${to}&token=${CONFIG.finnhubKey}`, { Accept: "application/json" });
  if (res.status !== 200) throw new Error(`Finnhub ${res.status}`);
  const rows = JSON.parse(res.body)?.earningsCalendar || [];
  return rows.map(r => ({ ticker: r.symbol, date: r.date, when: r.hour === "bmo" ? "before" : r.hour === "amc" ? "after" : "" }));
}
async function earningsFromNasdaq(date) {
  const res = await httpsGet(`https://api.nasdaq.com/api/calendar/earnings?date=${date}`, { Accept: "application/json" });
  if (res.status !== 200) throw new Error(`Nasdaq ${res.status}`);
  const rows = JSON.parse(res.body)?.data?.rows || [];
  return rows.map(r => ({ ticker: r.symbol, date, when: /pre/i.test(r.time || "") ? "before" : /after/i.test(r.time || "") ? "after" : "" }));
}
async function earningsFromFinviz(ticker) {
  const res = await httpsGet(`https://finviz.com/quote.ashx?t=${encodeURIComponent(ticker)}`);
  if (res.status !== 200) throw new Error(`Finviz ${res.status}`);
  const m = res.body.match(/Earnings<\/td>\s*<td[^>]*>\s*(?:<b>)?\s*([A-Z][a-z]{2})\s+(\d{1,2})(?:\s+(AMC|BMO))?/);
  if (!m) return null;
  const months = { Jan:0,Feb:1,Mar:2,Apr:3,May:4,Jun:5,Jul:6,Aug:7,Sep:8,Oct:9,Nov:10,Dec:11 };
  const now = new Date(etDateStr(0) + "T12:00:00Z");
  let year = now.getUTCFullYear();
  let d = new Date(Date.UTC(year, months[m[1]], parseInt(m[2], 10)));
  if (d < new Date(now.getTime() - 86400000)) d = new Date(Date.UTC(year + 1, months[m[1]], parseInt(m[2], 10)));
  return { ticker, date: d.toISOString().slice(0, 10), when: m[3] === "BMO" ? "before" : m[3] === "AMC" ? "after" : "" };
}
async function checkEarningsAlerts() {
  if (!CONFIG.telegram.token || !CONFIG.telegram.chatId) return;
  const today = etDateStr(0), tomorrow = etDateStr(1);
  const watch = new Set(CONFIG.watchlist.map(t => t.toUpperCase()));
  let found = [];
  try {
    if (CONFIG.finnhubKey) found = await earningsFromFinnhub(today, tomorrow);
    else found = [...await earningsFromNasdaq(today), ...await earningsFromNasdaq(tomorrow)];
  } catch (e) { console.error("[EARNINGS] primary source failed:", e.message); }
  found = found.filter(r => watch.has((r.ticker || "").toUpperCase()));
  if (!found.length) { // גיבוי Finviz לכל מניה ברשימה
    const results = await Promise.allSettled([...watch].map(t => earningsFromFinviz(t)));
    for (const r of results) if (r.status === "fulfilled" && r.value && (r.value.date === today || r.value.date === tomorrow)) found.push(r.value);
  }
  for (const r of found) {
    const ticker = r.ticker.toUpperCase();
    const key = `${ticker}|${r.date}`;
    if (sentEarningsAlerts.has(key)) continue;
    const whenHe = r.when === "before" ? "לפני פתיחת המסחר 🌅" : r.when === "after" ? "אחרי סגירת המסחר 🌙" : "שעה לא ידועה";
    const dayHe = r.date === tomorrow ? "מחר" : "היום";
    const dateHe = new Intl.DateTimeFormat("he-IL", { timeZone: "America/New_York", weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(new Date(r.date + "T12:00:00Z"));
    try {
      await sendTelegram(`📅 דוח כספי ${dayHe}: ${ticker}\n${dateHe}, ${whenHe}\nשים לב לפוזיציה לפני הדוח.`);
      sentEarningsAlerts.add(key);
      saveState();
      console.log(`[EARNINGS] alert sent ${key}`);
    } catch (e) { console.error("[EARNINGS] telegram failed:", e.message); }
  }
}

// ─── PRICE DATA — Yahoo Finance Chart API ─────────────────────────────────────
// interval: 1m | 5m | 1d
// range:    1d | 5d | 3mo | 6mo | 1y
async function fetchPriceData(ticker, interval, range) {
  const apiUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}` +
    `?interval=${interval}&range=${range}&includePrePost=false`;

  const res = await httpsGet(apiUrl, {
    Accept: "application/json",
    Referer: "https://finance.yahoo.com/",
  });

  if (res.status !== 200) throw new Error(`Yahoo chart API ${res.status}`);

  let json;
  try { json = JSON.parse(res.body); } catch { throw new Error("Invalid JSON from Yahoo"); }

  const result = json?.chart?.result?.[0];
  if (!result) throw new Error("No data returned");

  const timestamps = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  const opens   = q.open   || [];
  const highs   = q.high   || [];
  const lows    = q.low    || [];
  const closes  = q.close  || [];
  const volumes = q.volume || [];

  // Filter nulls
  const candles = timestamps.map((t, i) => ({
    t: t * 1000,
    o: opens[i],
    h: highs[i],
    l: lows[i],
    c: closes[i],
    v: volumes[i],
  })).filter(c => c.o != null && c.h != null && c.l != null && c.c != null);

  const meta = result.meta || {};

  return {
    ticker,
    interval,
    range,
    currency: meta.currency || "USD",
    regularMarketPrice: meta.regularMarketPrice,
    previousClose: meta.chartPreviousClose || meta.previousClose,
    candles,
  };
}

// ─── MA CALCULATOR ────────────────────────────────────────────────────────────
function calcMA(closes, period) {
  const result = new Array(closes.length).fill(null);
  for (let i = period - 1; i < closes.length; i++) {
    const slice = closes.slice(i - period + 1, i + 1);
    result[i] = slice.reduce((a, b) => a + b, 0) / period;
  }
  return result;
}

function checkMAStack(closes, periods) {
  // periods sorted ascending e.g. [5,9,20]
  // bullish stack: MA[0] > MA[1] > MA[2] (shortest on top)
  // bearish stack: MA[0] < MA[1] < MA[2]
  if (closes.length < Math.max(...periods)) return { bullish: false, bearish: false, values: {} };

  const values = {};
  for (const p of periods) {
    const ma = calcMA(closes, p);
    values[p] = ma[ma.length - 1];
  }

  const sorted = [...periods].sort((a, b) => a - b);
  let bullish = true, bearish = true;
  for (let i = 0; i < sorted.length - 1; i++) {
    if (values[sorted[i]] <= values[sorted[i + 1]]) bullish = false;
    if (values[sorted[i]] >= values[sorted[i + 1]]) bearish = false;
  }

  return { bullish, bearish, values };
}

// ─── BREAKOUT JOURNAL (Paper Tracking) ────────────────────────────────────────
// עוקב אחרי ביצועים בפועל של מועמדות מהסורק — לא מסחר אמיתי, רק מדידה.
function addToJournal(candidate) {
  const today = new Date().toISOString().slice(0, 10);
  // אל תוסיף כפילות לאותו טיקר באותו יום
  if (CONFIG.journal.find(j => j.ticker === candidate.ticker && j.addedDate === today)) {
    return null;
  }
  const entry = {
    id: `${candidate.ticker}-${today}-${Date.now()}`,
    ticker: candidate.ticker,
    company: candidate.company || "",
    addedDate: today,
    addedPrice: candidate.price,
    distFromHighPct: candidate.distFromHighPct,
    volRatio: candidate.volRatio,
    change: candidate.change,
    day1: null,
    day3: null,
    day5: null,
    status: "open",
  };
  CONFIG.journal.unshift(entry);
  if (CONFIG.journal.length > 500) CONFIG.journal.length = 500; // hard cap
  return entry;
}

function tradingDaysBetween(dateStr) {
  // מספר ימי מסחר גס (לא כולל סופ"ש) מתאריך נתון עד היום
  const start = new Date(dateStr + "T00:00:00");
  const now = new Date();
  let count = 0;
  const d = new Date(start);
  while (d < now) {
    d.setDate(d.getDate() + 1);
    const day = d.getDay();
    if (day !== 0 && day !== 6) count++;
  }
  return count;
}

async function updateJournalEntry(entry) {
  try {
    const data = await fetchPriceData(entry.ticker, "1d", "3mo");
    const candles = data.candles;
    if (!candles.length) return entry;

    // מצא את הנר של יום ההוספה (addedDate) כדי לחשב ימים יחסית אליו
    const addedIdx = candles.findIndex(c => {
      const d = new Date(c.t).toISOString().slice(0, 10);
      return d === entry.addedDate;
    });
    if (addedIdx === -1) return entry; // עדיין אין נתונים ליום הזה (למשל אם נוסף אחרי סגירה)

    const daysElapsed = tradingDaysBetween(entry.addedDate);

    // Day+1 — מחיר פתיחה למחרת (gap)
    if (!entry.day1 && candles[addedIdx + 1]) {
      const d1 = candles[addedIdx + 1];
      entry.day1 = {
        date: new Date(d1.t).toISOString().slice(0, 10),
        open: d1.o,
        close: d1.c,
        gapPct: entry.addedPrice ? Math.round(((d1.o - entry.addedPrice) / entry.addedPrice) * 1000) / 10 : null,
        dayPct: entry.addedPrice ? Math.round(((d1.c - entry.addedPrice) / entry.addedPrice) * 1000) / 10 : null,
      };
    }

    // Day+3 — סגירה אחרי 3 ימי מסחר
    if (!entry.day3 && candles[addedIdx + 3]) {
      const d3 = candles[addedIdx + 3];
      entry.day3 = {
        date: new Date(d3.t).toISOString().slice(0, 10),
        close: d3.c,
        pct: entry.addedPrice ? Math.round(((d3.c - entry.addedPrice) / entry.addedPrice) * 1000) / 10 : null,
      };
    }

    // Day+5 — סגירה אחרי 5 ימי מסחר, וסוגר את המעקב
    if (!entry.day5 && candles[addedIdx + 5]) {
      const d5 = candles[addedIdx + 5];
      entry.day5 = {
        date: new Date(d5.t).toISOString().slice(0, 10),
        close: d5.c,
        pct: entry.addedPrice ? Math.round(((d5.c - entry.addedPrice) / entry.addedPrice) * 1000) / 10 : null,
      };
      entry.status = "complete";
    } else if (entry.day1 && entry.status === "open") {
      entry.status = "tracking";
    }

    return entry;
  } catch (e) {
    return entry; // שמור מצב קודם אם הבקשה נכשלה
  }
}

async function refreshJournal() {
  const openEntries = CONFIG.journal.filter(j => j.status !== "complete");
  for (const entry of openEntries) {
    await updateJournalEntry(entry);
    await new Promise(r => setTimeout(r, 300)); // עדינות מול Yahoo
  }
}

function journalStats() {
  const complete = CONFIG.journal.filter(j => j.day1);
  if (complete.length === 0) {
    return { count: 0, withDay1: 0, withDay3: 0, withDay5: 0 };
  }
  const withDay1 = complete.filter(j => j.day1);
  const withDay3 = complete.filter(j => j.day3);
  const withDay5 = complete.filter(j => j.day5);

  const avg = (arr, getter) => arr.length ? Math.round((arr.reduce((s,x)=>s+getter(x),0) / arr.length) * 10) / 10 : null;
  const winRate = (arr, getter) => arr.length ? Math.round((arr.filter(x => getter(x) > 0).length / arr.length) * 1000) / 10 : null;

  return {
    count: CONFIG.journal.length,
    withDay1: withDay1.length,
    withDay3: withDay3.length,
    withDay5: withDay5.length,
    avgGapPct: avg(withDay1, j => j.day1.gapPct),
    avgDay1Pct: avg(withDay1, j => j.day1.dayPct),
    avgDay3Pct: avg(withDay3, j => j.day3.pct),
    avgDay5Pct: avg(withDay5, j => j.day5.pct),
    gapUpRate: winRate(withDay1, j => j.day1.gapPct),
    day3WinRate: winRate(withDay3, j => j.day3.pct),
    day5WinRate: winRate(withDay5, j => j.day5.pct),
  };
}

// ─── SCRAPERS ─────────────────────────────────────────────────────────────────
// פרסרי Finviz מותאמים ל-markup החדש (כמו ב-brief-market-news/src/lib/finviz.server.ts):
// סקרינר = div-ים עם data-column-id, חדשות = news-table עם Today/Yesterday/תאריך.
function decodeEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)));
}
function stripTags(str) {
  return decodeEntities(String(str || "").replace(/<[^>]*>?/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim());
}
function parseScreenerNumber(str) {
  if (!str) return null;
  const t = String(str).trim().replace(/[%,]/g, "");
  if (t === "-" || t === "") return null;
  const mult = /B$/i.test(t) ? 1e9 : /M$/i.test(t) ? 1e6 : /K$/i.test(t) ? 1e3 : 1;
  const num = parseFloat(t.replace(/[BMK]$/i, ""));
  return isNaN(num) ? null : num * mult;
}

// שעת קיר בניו-יורק → epoch ms (מטפל EST/EDT)
function easternToUtc(year, month, day, hh, mm) {
  const guess = Date.UTC(year, month, day, hh, mm);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(guess));
  const o = {};
  for (const part of parts) if (part.type !== "literal") o[part.type] = parseInt(part.value, 10);
  const asUtc = Date.UTC(o.year, o.month - 1, o.day, o.hour % 24, o.minute);
  return guess + (guess - asUtc);
}

function parseFinvizNews(html, limit = 15) {
  const table = html.match(/id="news-table"[\s\S]*?<\/table>/);
  if (!table) return [];
  const MONTHS = { Jan:0,Feb:1,Mar:2,Apr:3,May:4,Jun:5,Jul:6,Aug:7,Sep:8,Oct:9,Nov:10,Dec:11 };
  const nowParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const np = {};
  for (const part of nowParts) if (part.type !== "literal") np[part.type] = parseInt(part.value, 10);
  let cur = { year: np.year, month: np.month - 1, day: np.day };
  let curDateText = "";
  const out = [];
  const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = rowRe.exec(table[0])) !== null && out.length < limit) {
    const row = m[1];
    const dateCell = row.match(/<td[^>]*align="right"[^>]*>([\s\S]*?)<\/td>/);
    if (!dateCell) continue;
    const dateText = stripTags(dateCell[1]);
    const dm = dateText.match(/([A-Z][a-z]{2})-(\d{2})-(\d{2})/);
    if (dm) {
      cur = { year: 2000 + parseInt(dm[3], 10), month: MONTHS[dm[1]] ?? 0, day: parseInt(dm[2], 10) };
      curDateText = dm[0];
    } else if (/^Today\b/i.test(dateText)) {
      cur = { year: np.year, month: np.month - 1, day: np.day }; curDateText = "";
    } else if (/^Yesterday\b/i.test(dateText)) {
      const y = new Date(Date.UTC(np.year, np.month - 1, np.day) - 86400000);
      cur = { year: y.getUTCFullYear(), month: y.getUTCMonth(), day: y.getUTCDate() }; curDateText = "";
    }
    const tm = dateText.match(/(\d{1,2}):(\d{2})(AM|PM)/);
    const link = row.match(/href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!link) continue;
    const headline = stripTags(link[2]);
    if (!headline) continue;
    let hh = tm ? parseInt(tm[1], 10) % 12 : 12;
    if (tm && tm[3] === "PM") hh += 12;
    const srcMatch = row.match(/class="news-link-right"[^>]*>([\s\S]*?)<\/(?:span|div)>/);
    const ts = easternToUtc(cur.year, cur.month, cur.day, hh, tm ? parseInt(tm[2], 10) : 0);
    out.push({
      headline,
      url: decodeEntities(link[1]),
      time: curDateText ? `${curDateText} ${tm ? tm[0] : ""}`.trim() : (tm ? tm[0] : dateText),
      source: srcMatch ? stripTags(srcMatch[1]).replace(/^\(|\)$/g, "") : "Finviz",
      provider: "finviz",
      ts,
    });
  }
  return out;
}

async function scrapeFinviz(ticker) {
  const res = await httpsGet(`https://finviz.com/quote.ashx?t=${encodeURIComponent(ticker)}&p=d`, { Referer: "https://finviz.com/" });
  if (res.status !== 200) throw new Error(`Finviz ${res.status}`);
  const news = parseFinvizNews(res.body, 15);
  if (!news.length) throw new Error(`Finviz 200 but 0 headlines parsed (html ${res.body.length} bytes, news-table: ${res.body.includes('id="news-table"')})`);
  return news;
}

// Yahoo: ה-HTML של עמוד החדשות כבר לא נפרס; משתמשים ב-Search API (JSON),
// ובגיבוי ב-RSS הרשמי של Yahoo Finance.
async function scrapeYahoo(ticker) {
  const apiUrl = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(ticker)}&newsCount=15&quotesCount=0`;
  const res = await httpsGet(apiUrl, { Accept: "application/json", Referer: "https://finance.yahoo.com/" });
  if (res.status === 200) {
    let json;
    try { json = JSON.parse(res.body); } catch { json = null; }
    const items = (json?.news || []).map(n => ({
      headline: decodeEntities(n.title || ""),
      url: n.link || "",
      time: n.providerPublishTime ? new Date(n.providerPublishTime * 1000).toISOString() : "Yahoo Finance",
      source: n.publisher || "Yahoo Finance",
      provider: "yahoo",
      ts: n.providerPublishTime ? n.providerPublishTime * 1000 : null,
    })).filter(n => n.headline);
    if (items.length) return items;
  }
  const rss = await httpsGet(
    `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(ticker)}&region=US&lang=en-US`,
    { Accept: "application/rss+xml,text/xml,*/*", Referer: "https://finance.yahoo.com/" });
  if (rss.status !== 200) throw new Error(`Yahoo search ${res.status}, RSS ${rss.status}`);
  const items = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = itemRe.exec(rss.body)) !== null && items.length < 15) {
    const title = stripTags((m[1].match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/) || [])[1] || "");
    const link = stripTags((m[1].match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "");
    const pub = stripTags((m[1].match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || "");
    if (!title) continue;
    const ts = pub ? Date.parse(pub) : NaN;
    items.push({ headline: title, url: link, time: pub || "Yahoo Finance", source: "Yahoo Finance", provider: "yahoo", ts: isNaN(ts) ? null : ts });
  }
  if (!items.length) throw new Error(`Yahoo search ${res.status} and RSS parsed 0 items`);
  return items;
}

// ─── FINVIZ SCREENER ──────────────────────────────────────────────────────────
// v=111 (Overview): No. Ticker Company Sector Industry Country MarketCap P/E Price Change Volume
function parseFinvizScreener(html) {
  const out = [];
  const seen = new Set();
  const push = (r) => {
    if (!/^[A-Z.\-]{1,6}$/.test(r.ticker || "") || seen.has(r.ticker)) return;
    seen.add(r.ticker);
    out.push({
      ticker: r.ticker,
      company: r.company || r.ticker,
      sector: r.sector || "", industry: r.industry || "", country: r.country || "",
      price: parseScreenerNumber(r.price),
      change: r.change ? parseFloat(String(r.change).replace("%", "")) : null,
      volume: parseScreenerNumber(r.volume),
    });
  };
  if (html.includes("data-column-id=")) {
    const cellRe = /data-column-id="(\w+)"[^>]*>([\s\S]*?)(?=data-column-id="|$)/g;
    let cm, cur = {};
    const flush = () => {
      if (cur.ticker) push({ ticker: cur.ticker, company: cur.company, sector: cur.sector, industry: cur.industry, country: cur.country, price: cur.price, change: cur.change, volume: cur.volume });
      cur = {};
    };
    while ((cm = cellRe.exec(html)) !== null) {
      const [, col, raw] = cm;
      if (col === "row" && Object.keys(cur).length > 0) flush();
      if (col === "ticker") {
        const tm = raw.match(/\/quote\?t=([A-Z.\-]+)/) || raw.match(/quote\.ashx\?t=([A-Z.\-]+)/);
        cur.ticker = tm ? tm[1] : stripTags(raw);
      } else {
        cur[col] = stripTags(raw);
      }
    }
    flush();
    return out;
  }
  // Legacy styled-row table
  const rowRe = /<tr[^>]*class="[^"]*styled-row[^"]*"[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = rowRe.exec(html)) !== null) {
    const cells = [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(c => stripTags(c[1]));
    if (cells.length < 10) continue;
    push({ ticker: cells[1], company: cells[2], sector: cells[3], industry: cells[4], country: cells[5], price: cells[8], change: cells[9], volume: cells[10] });
  }
  return out;
}

async function scrapeFinvizScreener(signal, filters = "", maxRows = 60) {
  const rows = [];
  const seen = new Set();
  let offset = 1; // finviz pagination: r=1, r=21, r=41...
  while (rows.length < maxRows) {
    const qs = ["v=111", signal ? `s=${signal}` : "", filters ? `f=${filters}` : "", `r=${offset}`].filter(Boolean).join("&");
    const res = await httpsGet(`https://finviz.com/screener.ashx?${qs}`, { Referer: "https://finviz.com/" });
    if (res.status !== 200) throw new Error(`Finviz screener ${res.status}`);
    const page = parseFinvizScreener(res.body);
    let added = 0;
    for (const r of page) {
      if (seen.has(r.ticker)) continue;
      seen.add(r.ticker); rows.push(r); added++;
      if (rows.length >= maxRows) break;
    }
    if (added === 0 || page.length < 20) break;
    offset += 20;
    if (offset > 200) break;
  }
  if (!rows.length) throw new Error("Finviz screener parsed 0 rows");
  return rows;
}

// גיבוי Yahoo predefined screener אם Finviz חסום/ריק מהשרת
async function scrapeYahooScreener(scrId, maxRows = 60) {
  const res = await httpsGet(
    `https://query1.finance.yahoo.com/v1/finance/screener/predefined/saved?count=${maxRows}&scrIds=${scrId}`,
    { Accept: "application/json", Referer: "https://finance.yahoo.com/" });
  if (res.status !== 200) throw new Error(`Yahoo screener ${res.status}`);
  const quotes = JSON.parse(res.body)?.finance?.result?.[0]?.quotes || [];
  const rows = quotes.map(q => ({
    ticker: q.symbol,
    company: q.shortName || q.longName || q.symbol,
    price: q.regularMarketPrice ?? null,
    change: q.regularMarketChangePercent ?? null,
    volume: q.regularMarketVolume ?? null,
  })).filter(r => /^[A-Z.\-]{1,6}$/.test(r.ticker || ""));
  if (!rows.length) throw new Error(`Yahoo screener ${scrId} parsed 0 rows`);
  return rows;
}

// ─── SENTIMENT ────────────────────────────────────────────────────────────────
function classify(headline) {
  if (CONFIG.strongBull.test(headline)) return "bullish";
  if (CONFIG.strongBear.test(headline)) return "bearish";
  if (/\b(gain|up|rise|high|beat|profit|growth|positive|launch|partnership)\b/i.test(headline)) return "weakBull";
  if (/\b(fall|drop|down|loss|risk|weak|cut|delay|concern|pressure)\b/i.test(headline)) return "weakBear";
  return "neutral";
}

// ─── EMAIL (raw SMTP/TLS, no npm) ─────────────────────────────────────────────
function b64(s) { return Buffer.from(s).toString("base64"); }

function sendGmail(to, subject, bodyHtml) {
  return new Promise((resolve, reject) => {
    if (!CONFIG.gmail.user || !CONFIG.gmail.pass) return reject(new Error("Gmail not configured"));
    const socket = net.createConnection(587, "smtp.gmail.com");
    let state = "connect", buf = "";
    const send = cmd => socket.write(cmd);

    const msg = [`From: PULSE Alerts <${CONFIG.gmail.user}>`, `To: ${to}`,
      `Subject: ${subject}`, `MIME-Version: 1.0`, `Content-Type: text/html; charset=UTF-8`, ``, bodyHtml].join("\r\n");

    socket.on("data", chunk => {
      buf += chunk.toString();
      const lines = buf.split("\r\n"); buf = lines.pop();
      for (const line of lines) {
        const code = parseInt(line);
        if (state === "connect" && code === 220) { state = "ehlo"; send("EHLO pulse\r\n"); }
        else if (state === "ehlo" && code === 250 && !line.includes("-")) { state = "starttls"; send("STARTTLS\r\n"); }
        else if (state === "starttls" && code === 220) {
          state = "tlsehlo";
          const tlsSock = tls.connect({ socket, servername: "smtp.gmail.com" }, () => send("EHLO pulse\r\n"));
          let tb = "";
          tlsSock.on("data", d => {
            tb += d.toString();
            const tls_lines = tb.split("\r\n"); tb = tls_lines.pop();
            for (const tl of tls_lines) {
              const tc = parseInt(tl);
              if (state === "tlsehlo" && tc === 250 && !tl.includes("-")) { state = "auth"; send("AUTH LOGIN\r\n"); }
              else if (state === "auth" && tc === 334) { state = "user"; send(b64(CONFIG.gmail.user) + "\r\n"); }
              else if (state === "user" && tc === 334) { state = "pass"; send(b64(CONFIG.gmail.pass) + "\r\n"); }
              else if (state === "pass" && tc === 235) { state = "from"; send(`MAIL FROM:<${CONFIG.gmail.user}>\r\n`); }
              else if (state === "from" && tc === 250) { state = "rcpt"; send(`RCPT TO:<${to}>\r\n`); }
              else if (state === "rcpt" && tc === 250) { state = "data"; send("DATA\r\n"); }
              else if (state === "data" && tc === 354) { state = "body"; send(msg + "\r\n.\r\n"); }
              else if (state === "body" && tc === 250) { state = "quit"; send("QUIT\r\n"); resolve(); tlsSock.destroy(); socket.destroy(); }
              else if (tc >= 400) { reject(new Error(`SMTP ${tc}: ${tl}`)); socket.destroy(); }
            }
          });
          socket.write = d => tlsSock.write(d);
        }
      }
    });
    socket.on("error", reject);
    socket.setTimeout(15000, () => { socket.destroy(); reject(new Error("SMTP timeout")); });
  });
}

// ─── EMAIL TEMPLATES ──────────────────────────────────────────────────────────
function buildNewsEmail(ticker, alerts) {
  const rows = alerts.map(a => {
    const isBull = classify(a.headline) === "bullish";
    return `<tr><td style="padding:12px 16px;border-bottom:1px solid #1a1a1a;">
      <div style="font-size:13px;color:#eee;margin-bottom:6px;font-family:Georgia,serif;">${a.headline}</div>
      <div><span style="font-size:11px;font-weight:800;color:${isBull ? "#00c864" : "#ff4444"};">${isBull ? "▲ BULLISH" : "▼ BEARISH"}</span>
      <span style="font-size:11px;color:#444;margin-left:10px;">${a.source} · ${a.time}</span>
      ${a.url ? `<a href="${a.url}" style="font-size:11px;color:#e8ff47;text-decoration:none;margin-left:10px;">קרא ↗</a>` : ""}</div>
    </td></tr>`;
  }).join("");
  return emailWrap(ticker, "Breaking Alert", `<table style="width:100%;border-collapse:collapse;background:#111;border-radius:10px;">${rows}</table>`);
}

function buildMAEmail(ticker, periods, values, direction) {
  const sorted = [...periods].sort((a, b) => a - b);
  const rows = sorted.map(p => `<tr><td style="padding:10px 16px;border-bottom:1px solid #1a1a1a;font-family:monospace;">
    <span style="color:#555;">MA${p}</span>
    <span style="color:#eee;float:right;font-weight:700;">$${values[p]?.toFixed(2)}</span>
  </td></tr>`).join("");
  const isBull = direction === "bullish";
  const desc = isBull
    ? `ממוצעים נעים מסודרים בסדר עולה — MA${sorted[0]} > MA${sorted[1]}${sorted[2] ? ` > MA${sorted[2]}` : ""}`
    : `ממוצעים נעים מסודרים בסדר יורד — MA${sorted[0]} < MA${sorted[1]}${sorted[2] ? ` < MA${sorted[2]}` : ""}`;
  return emailWrap(ticker, `MA Stack ${isBull ? "▲ Bullish" : "▼ Bearish"}`,
    `<div style="padding:14px 16px;background:${isBull ? "rgba(0,200,100,0.1)" : "rgba(255,60,60,0.1)"};border-radius:8px;margin-bottom:16px;font-size:13px;color:${isBull ? "#00c864" : "#ff4444"};">${desc}</div>
     <table style="width:100%;border-collapse:collapse;background:#111;border-radius:10px;">${rows}</table>`);
}

function buildBreakoutEmail(candidates) {
  const rows = candidates.map(c => `<tr><td style="padding:12px 16px;border-bottom:1px solid #1a1a1a;">
    <div style="font-size:15px;font-weight:800;color:#eee;font-family:monospace;">${c.ticker}
      <span style="font-size:12px;color:#888;font-weight:400;">${c.company || ""}</span></div>
    <div style="font-size:12px;color:#aaa;margin-top:4px;">
      $${c.price != null ? Number(c.price).toFixed(2) : "?"} · שינוי ${c.change != null ? c.change + "%" : "?"}
      · נפח x${c.volRatio != null ? c.volRatio.toFixed(1) : "?"} מהממוצע
      · מרחק מהשיא ${c.distFromHighPct != null ? c.distFromHighPct + "%" : "?"}</div>
  </td></tr>`).join("");
  return emailWrap("BREAKOUT", "מועמדות פריצה חדשות",
    `<table style="width:100%;border-collapse:collapse;background:#111;border-radius:10px;">${rows}</table>`);
}

function emailWrap(ticker, label, content) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="background:#080808;margin:0;padding:20px;font-family:Inter,Arial,sans-serif;">
<div style="max-width:580px;margin:0 auto;">
  <div style="padding:16px 0;border-bottom:1px solid #1a1a1a;margin-bottom:20px;">
    <span style="font-size:13px;font-weight:900;color:#e8ff47;letter-spacing:0.2em;font-family:monospace;">PULSE</span>
    <span style="font-size:11px;color:#333;margin-left:10px;letter-spacing:0.1em;text-transform:uppercase;">${label}</span>
  </div>
  <div style="font-size:26px;font-weight:900;color:#eee;font-family:monospace;margin-bottom:4px;">${ticker}</div>
  <div style="font-size:11px;color:#444;margin-bottom:18px;">${new Date().toLocaleString("he-IL")}</div>
  ${content}
  <div style="padding:20px 0;font-size:10px;color:#222;text-align:center;">PULSE · אין לראות בהתראות אלו ייעוץ השקעות</div>
</div></body></html>`;
}

// ─── ALERT STATE ──────────────────────────────────────────────────────────────
const sentNewsAlerts = new Map();
const maStackState   = new Map(); // ticker -> last fired direction

// רק מציץ — לא מסמן. הסימון קורה ב-markNewsSent אחרי שליחה שהצליחה,
// כדי שכשל טלגרם/מייל לא יבלע את הכותרת לנצח.
function peekNewStrongNews(ticker, items) {
  const seen = sentNewsAlerts.get(ticker) || new Set();
  const inBatch = new Set();
  const freshCutoff = Date.now() - 6 * 60 * 60 * 1000;
  return items.filter(n => {
    const key = n.headline.toLowerCase().replace(/\s+/g, " ").trim();
    const cls = classify(n.headline);
    // כותרת ישנה מ-6 שעות לא מתריעה (מונע הצפה אחרי restart/deploy עם state ריק)
    if (n.ts && n.ts < freshCutoff) return false;
    if ((cls !== "bullish" && cls !== "bearish") || seen.has(n.headline) || inBatch.has(key)) return false;
    inBatch.add(key);
    return true;
  });
}
function markNewsSent(ticker, items) {
  if (!sentNewsAlerts.has(ticker)) sentNewsAlerts.set(ticker, new Set());
  const seen = sentNewsAlerts.get(ticker);
  items.forEach(n => seen.add(n.headline));
  if (seen.size > 200) sentNewsAlerts.set(ticker, new Set([...seen].slice(-200)));
}

// ─── POLLING ──────────────────────────────────────────────────────────────────
let pollInProgress = false;
async function pollAndAlert() {
  const hasTelegram = !!(CONFIG.telegram.token && CONFIG.telegram.chatId);
  const hasEmail = !!(CONFIG.alertTo && CONFIG.gmail.user && CONFIG.gmail.pass);
  if (!hasTelegram && !hasEmail) return;
  if (pollInProgress) return;
  pollInProgress = true;
  DIAG.lastPollAt = new Date().toISOString();
  DIAG.lastPollError = null;
  try {
    for (const ticker of CONFIG.watchlist) {
      const diag = { finviz: 0, yahoo: 0, total: 0, strongNew: 0, alertSent: false, errors: {} };
      try {
        const [fv, yf] = await Promise.allSettled([scrapeFinviz(ticker), scrapeYahoo(ticker)]);
        if (fv.status === "fulfilled") diag.finviz = fv.value.length; else diag.errors.finviz = diagError(fv.reason);
        if (yf.status === "fulfilled") diag.yahoo = yf.value.length; else diag.errors.yahoo = diagError(yf.reason);
        const all = [...(fv.status === "fulfilled" ? fv.value : []), ...(yf.status === "fulfilled" ? yf.value : [])];
        diag.total = all.length;
        const newsAlerts = peekNewStrongNews(ticker, all);
        diag.strongNew = newsAlerts.length;
        if (newsAlerts.length > 0) {
          let delivered = false;
          if (hasTelegram) {
            try {
              const lines = newsAlerts.map(n => `${classify(n.headline) === "bullish" ? "🟢" : "🔴"} ${n.headline}${n.url ? "\n" + n.url : ""}`);
              await sendTelegram(`🚨 PULSE — ${ticker} חדשות:\n` + lines.join("\n\n"));
              delivered = true;
            } catch (e) {
              diag.errors.telegram = diagError(e);
              console.error(`[ALERT] Telegram failed for ${ticker}:`, e.message);
            }
          }
          if (!delivered && hasEmail) {
            try {
              await sendGmail(CONFIG.alertTo, `🚨 PULSE — ${ticker}: ${newsAlerts.length} חדשות חזקות`, buildNewsEmail(ticker, newsAlerts));
              delivered = true;
            } catch (e) { diag.errors.email = diagError(e); }
          }
          if (delivered) {
            markNewsSent(ticker, newsAlerts);
            diag.alertSent = true;
            console.log(`[ALERT] News sent for ${ticker}`);
          } else {
            console.error(`[ALERT] News for ${ticker} NOT marked sent — will retry next poll`);
          }
        }
      } catch (e) {
        diag.errors.poll = diagError(e);
        DIAG.lastPollError = `${ticker}: ${diagError(e)}`;
        console.error(`[POLL] ${ticker}:`, e.message);
      }
      DIAG.lastPollPerTicker[ticker] = { at: new Date().toISOString(), ...diag };

      // MA Stack alerts
      const maConf = CONFIG.maConfigs[ticker];
      if (maConf && maConf.periods && maConf.periods.length >= 2) {
        try {
          const data = await fetchPriceData(ticker, "1d", "3mo");
          const closes = data.candles.map(c => c.c);
          const { bullish, bearish, values } = checkMAStack(closes, maConf.periods);
          const prevDir = maStackState.get(ticker);
          const direction = bullish ? "bullish" : bearish ? "bearish" : null;
          if (direction && direction !== prevDir) {
            const subj = `📊 PULSE MA Stack — ${ticker} ${direction === "bullish" ? "▲ Bullish" : "▼ Bearish"}`;
            await sendGmail(CONFIG.alertTo, subj, buildMAEmail(ticker, maConf.periods, values, direction));
            maStackState.set(ticker, direction); // רק אחרי שליחה שהצליחה
            console.log(`[MA ALERT] ${ticker} ${direction} stack`);
          } else if (!direction && prevDir) {
            maStackState.set(ticker, null);
          }
        } catch (e) {
          console.error(`[MA] ${ticker}:`, e.message);
        }
      }
      await new Promise(r => setTimeout(r, 800));
    }
  } finally {
    DIAG.lastPollFinishedAt = new Date().toISOString();
    pollInProgress = false;
    saveState();
  }
}

// ─── BREAKOUT SCREENER (משותף ל-endpoint ולסריקה האוטומטית) ─────────────────
async function runBreakoutScreener({ float = "u50", minPrice = 1, closeNearHighPct = 15 } = {}) {
  const floatFilter = `sh_float_${float}`;
  const [volumeRes, gainersRes] = await Promise.allSettled([
    scrapeFinvizScreener("ta_unusualvolume", floatFilter, 60),
    scrapeFinvizScreener("ta_topgainers",    floatFilter, 60),
  ]);
  let volumeList  = volumeRes.status  === "fulfilled" ? volumeRes.value  : [];
  let gainersList = gainersRes.status === "fulfilled" ? gainersRes.value : [];
  const sources = { unusualVolume: volumeList.length ? "finviz" : null, topGainers: gainersList.length ? "finviz" : null };
  const errors = {};
  if (volumeRes.status === "rejected") errors.unusualVolume = diagError(volumeRes.reason);
  if (gainersRes.status === "rejected") errors.topGainers = diagError(gainersRes.reason);
  // גיבוי Yahoo אם Finviz חסום/ריק מהשרת (בלי פילטר float — לא קיים ב-Yahoo predefined)
  if (!volumeList.length) {
    try { volumeList = await scrapeYahooScreener("most_actives", 60); sources.unusualVolume = "yahoo:most_actives"; }
    catch (e) { errors.unusualVolumeYahoo = diagError(e); }
  }
  if (!gainersList.length) {
    try { gainersList = await scrapeYahooScreener("day_gainers", 60); sources.topGainers = "yahoo:day_gainers"; }
    catch (e) { errors.topGainersYahoo = diagError(e); }
  }
  const gainersSet = new Set(gainersList.map(r => r.ticker));
  let candidates = volumeList.filter(r => gainersSet.has(r.ticker));
  candidates = candidates.map(c => {
    const g = gainersList.find(x => x.ticker === c.ticker);
    return { ...c, change: g?.change ?? c.change, price: c.price ?? g?.price };
  }).filter(c => c.price == null || c.price >= minPrice);

  if (candidates.length === 0) {
    return { count: 0, candidates: [], scanned: { unusualVolume: volumeList.length, topGainers: gainersList.length, overlap: 0 },
             sources, errors,
             note: "No overlap between Unusual Volume and Top Gainers right now" };
  }
  const enriched = await Promise.allSettled(candidates.map(async (c) => {
    const data = await fetchPriceData(c.ticker, "1d", "3mo");
    const candles = data.candles;
    if (!candles.length) throw new Error("no candle data");
    const today = candles[candles.length - 1];
    const range = today.h - today.l;
    const distFromHighPct = range > 0 ? ((today.h - today.c) / range) * 100 : 0;
    const priorVolumes = candles.slice(-21, -1).map(x => x.v).filter(v => v != null);
    const avgVol = priorVolumes.length ? priorVolumes.reduce((a,b)=>a+b,0) / priorVolumes.length : null;
    return {
      ticker: c.ticker, company: c.company, price: today.c, change: c.change,
      volume: today.v, avgVolume: avgVol, volRatio: avgVol ? today.v / avgVol : null,
      dayHigh: today.h, dayLow: today.l,
      distFromHighPct: Math.round(distFromHighPct * 10) / 10,
      closeNearHigh: distFromHighPct <= closeNearHighPct,
    };
  }));
  const results = enriched.filter(r => r.status === "fulfilled").map(r => r.value)
    .sort((a, b) => (b.volRatio || 0) - (a.volRatio || 0));
  return { count: results.length,
           scanned: { unusualVolume: volumeList.length, topGainers: gainersList.length, overlap: candidates.length },
           sources, errors,
           candidates: results };
}

// ─── AUTO SCAN ────────────────────────────────────────────────────────────────
function etNow() {
  // שעה ותאריך בניו-יורק, כולל שעון קיץ/חורף
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date());
  const get = t => parts.find(x => x.type === t)?.value;
  return {
    weekday: get("weekday"),
    date: `${get("year")}-${get("month")}-${get("day")}`,
    minutes: parseInt(get("hour"), 10) % 24 * 60 + parseInt(get("minute"), 10),
  };
}
function isUsMarketHours() {
  const { weekday, minutes } = etNow();
  if (weekday === "Sat" || weekday === "Sun") return false;
  return minutes >= 4 * 60 && minutes < 20 * 60; // פרה-מרקט 04:00 עד אחרי-מסחר 20:00 ET
}

let scanInProgress = false;
async function autoScanBreakouts(force = false) {
  if (scanInProgress) return { skipped: "scan already running" };
  if (!force && !isUsMarketHours()) return { skipped: "outside US market hours" };
  scanInProgress = true;
  try {
    const result = await runBreakoutScreener({});
    const candidates = result.candidates;
    const today = etNow().date;
    if (CONFIG.seenCandidates.date !== today) CONFIG.seenCandidates = { date: today, tickers: [] };
    const seen = new Set(CONFIG.seenCandidates.tickers);
    const fresh = candidates.filter(c => !seen.has(c.ticker));
    fresh.forEach(c => addToJournal(c));
    CONFIG.lastScan = {
      at: new Date().toISOString(), count: candidates.length,
      scanned: result.scanned, sources: result.sources, errors: result.errors,
      newTickers: fresh.map(c => c.ticker), alertDelivered: null,
    };
    DIAG.lastScanError = null;
    if (fresh.length) {
      console.log(`[SCAN] ${fresh.length} new breakout candidates: ${fresh.map(c => c.ticker).join(", ")}`);
      const delivered = await alertBreakouts(fresh);
      CONFIG.lastScan.alertDelivered = delivered;
      // מסמנים כ"נראה" רק אם ההתראה באמת נשלחה; כשל = ניסיון חוזר בסריקה הבאה
      if (delivered) {
        fresh.forEach(c => seen.add(c.ticker));
        CONFIG.seenCandidates.tickers = [...seen];
      }
    }
    saveState();
    return { count: candidates.length, scanned: result.scanned, newTickers: fresh.map(c => c.ticker), alertDelivered: CONFIG.lastScan.alertDelivered };
  } catch (e) {
    DIAG.lastScanError = diagError(e);
    CONFIG.lastScan = { at: new Date().toISOString(), count: 0, error: diagError(e) };
    saveState();
    throw e;
  } finally { scanInProgress = false; }
}

async function alertBreakouts(fresh) {
  const lines = fresh.map(c =>
    `${c.ticker} $${c.price != null ? Number(c.price).toFixed(2) : "?"} (${c.change != null ? c.change + "%" : "?"})` +
    ` נפח x${c.volRatio != null ? c.volRatio.toFixed(1) : "?"} · מרחק מהשיא ${c.distFromHighPct != null ? c.distFromHighPct + "%" : "?"}${c.company ? " · " + c.company : ""}`);
  // טלגרם קודם אם מוגדר, אחרת מייל במנגנון הקיים
  if (CONFIG.telegram.token && CONFIG.telegram.chatId) {
    try {
      await sendTelegram(`🚀 PULSE פריצות חדשות (${fresh.length}):\n` + lines.join("\n"));
      console.log("[SCAN] Telegram alert sent");
      return true;
    } catch (e) { console.error("[SCAN] Telegram failed, falling back to email:", e.message); }
  }
  if (CONFIG.alertTo && CONFIG.gmail.user && CONFIG.gmail.pass) {
    try {
      await sendGmail(CONFIG.alertTo, `🚀 PULSE — ${fresh.length} מועמדות פריצה חדשות: ${fresh.map(c => c.ticker).join(", ")}`,
        buildBreakoutEmail(fresh));
      console.log("[SCAN] Email alert sent");
      return true;
    } catch (e) { console.error("[SCAN] Email failed:", e.message); }
  } else {
    console.log("[SCAN] No alert channel configured (Telegram / Gmail) — candidates saved to journal only");
  }
  return false;
}

// ─── HTTP SERVER ──────────────────────────────────────────────────────────────
function cors(req, res) {
  // CORS_ORIGIN ב-env מגביל ל-origin אחד; בלי הגדרה נשאר פתוח לתאימות עם ה-PWA הקיים
  const origin = req.headers.origin;
  if (CONFIG.corsOrigin) {
    if (origin === CONFIG.corsOrigin) res.setHeader("Access-Control-Allow-Origin", origin);
  } else {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Pulse-Token");
}

// כתיבה מוגנת בטוקן אם PULSE_TOKEN מוגדר. בלי טוקן ב-env — התנהגות קודמת (פתוח),
// כדי לא לשבור את הממשק הקיים לפני שמגדירים אותו ב-Render.
function requireToken(req, res) {
  if (!CONFIG.pulseToken) return true;
  const given = req.headers["x-pulse-token"] ||
    (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (given === CONFIG.pulseToken) return true;
  res.writeHead(401);
  res.end(JSON.stringify({ error: "Unauthorized — missing or wrong X-Pulse-Token" }));
  return false;
}

function readBody(req) {
  return new Promise(resolve => {
    let b = "";
    req.on("data", c => b += c);
    req.on("end", () => { try { resolve(JSON.parse(b)); } catch { resolve({}); } });
  });
}


// ─── OPTIONS WALLS — קירות גמא / Max Pain מ-Yahoo Finance (חינם, עם crumb) ──
let yahooSession = null; // { cookie, crumb, at }
function httpsGetWithCookies(targetUrl, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = url.parse(targetUrl);
    const req = https.request({
      hostname: parsed.hostname, path: parsed.path, method: "GET",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Accept: "application/json,*/*;q=0.8", ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        body: Buffer.concat(chunks).toString(),
        cookies: (res.headers["set-cookie"] || []).map(c => c.split(";")[0]).join("; "),
      }));
    });
    req.on("error", reject);
    req.setTimeout(20000, () => { req.destroy(); reject(new Error("Timeout")); });
    req.end();
  });
}
async function getYahooSession(force = false) {
  if (!force && yahooSession && Date.now() - yahooSession.at < 30 * 60 * 1000) return yahooSession;
  // Try several cookie sources; datacenter IPs sometimes need the full visit
  let cookie = "";
  for (const u of ["https://fc.yahoo.com", "https://finance.yahoo.com/quote/SPY", "https://query2.finance.yahoo.com/ws/fundamental/v1/financials/SPY"]) {
    try {
      const r = await httpsGetWithCookies(u, { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" });
      if (r.cookies) { cookie = cookie ? cookie + "; " + r.cookies : r.cookies; }
      if (cookie.includes("A3=") || cookie.includes("A1=")) break;
    } catch { /* try next */ }
  }
  let crumb = "";
  for (const host of ["query2.finance.yahoo.com", "query1.finance.yahoo.com"]) {
    try {
      const cr = await httpsGetWithCookies(`https://${host}/v1/test/getcrumb`, { Cookie: cookie });
      const c = (cr.body || "").trim();
      if (c && c.length <= 40 && !c.includes("{")) { crumb = c; break; }
    } catch { /* try next */ }
  }
  if (!crumb) throw new Error("Yahoo crumb failed (cookie " + (cookie ? "ok" : "empty") + ")");
  yahooSession = { cookie, crumb, at: Date.now() };
  return yahooSession;
}
async function fetchOptionsWallsNasdaq(symbol) {
  let json = null, lastErr = null;
  for (const asset of ["etf", "stocks"]) {
    try {
      const res = await httpsGetWithCookies(
        `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/option-chain?assetclass=${asset}&limit=9999&fromdate=all&todate=undefined&excode=oprac&callput=callput&money=all&type=all`,
        { Accept: "application/json", Referer: `https://www.nasdaq.com/market-activity/${asset}/${symbol.toLowerCase()}/option-chain` });
      if (res.status !== 200) throw new Error(`Nasdaq ${res.status}`);
      json = JSON.parse(res.body);
      if (json?.data?.table?.rows?.length) break;
      json = null;
    } catch (e) { lastErr = e; }
  }
  const rows = json?.data?.table?.rows;
  if (!rows?.length) throw lastErr || new Error("Nasdaq empty chain");
  const spotMatch = String(json.data.lastTrade || "").match(/[\d,]+\.\d+/);
  const spot = spotMatch ? parseFloat(spotMatch[0].replace(/,/g, "")) : null;
  // nearest expiry group
  const expiries = [...new Set(rows.map(r => r.expiryDate).filter(Boolean))];
  const expiry = expiries[0] || null;
  const chainRows = rows.filter(r => r.strike && (!expiry || r.expiryDate === expiry));
  const num = (v) => { const n = parseFloat(String(v ?? "").replace(/,/g, "")); return Number.isFinite(n) ? n : 0; };
  const calls = chainRows.map(r => ({ strike: num(r.strike), oi: num(r.c_Openinterest) })).filter(c => c.strike > 0);
  const puts = chainRows.map(r => ({ strike: num(r.strike), oi: num(r.p_Openinterest) })).filter(p => p.strike > 0);
  const callWall = calls.filter(c => spot == null || c.strike >= spot).sort((a, b) => b.oi - a.oi)[0] || null;
  const putWall = puts.filter(p => spot == null || p.strike <= spot).sort((a, b) => b.oi - a.oi)[0] || null;
  const strikes = [...new Set([...calls, ...puts].map(o => o.strike))].sort((a, b) => a - b);
  let maxPain = null, bestPain = Infinity;
  for (const k of strikes) {
    let pain = 0;
    for (const c of calls) if (k > c.strike) pain += (k - c.strike) * c.oi;
    for (const p of puts) if (k < p.strike) pain += (p.strike - k) * p.oi;
    if (pain < bestPain) { bestPain = pain; maxPain = k; }
  }
  const totalCallOi = calls.reduce((s, c) => s + c.oi, 0);
  const totalPutOi = puts.reduce((s, p) => s + p.oi, 0);
  const pct = (v) => (spot && v != null) ? +(((v - spot) / spot) * 100).toFixed(2) : null;
  const byStrike = strikes.map(k => ({
    strike: k,
    callOi: calls.find(c => c.strike === k)?.oi || 0,
    putOi: puts.find(p => p.strike === k)?.oi || 0,
  }));
  return {
    symbol, spot, expiry,
    callWall: callWall ? { strike: callWall.strike, oi: callWall.oi, distPct: pct(callWall.strike) } : null,
    putWall: putWall ? { strike: putWall.strike, oi: putWall.oi, distPct: pct(putWall.strike) } : null,
    maxPain, maxPainDistPct: pct(maxPain),
    putCallOiRatio: totalCallOi ? +(totalPutOi / totalCallOi).toFixed(2) : null,
    totalCallOi, totalPutOi,
    thinLiquidity: (totalCallOi + totalPutOi) < 5000,
    topStrikes: [...byStrike].sort((a, b) => (b.callOi + b.putOi) - (a.callOi + a.putOi)).slice(0, 8).sort((a, b) => a.strike - b.strike),
    asOf: new Date().toISOString(), source: "Nasdaq options (delayed)",
  };
}


// CBOE delayed quotes — free, no key, includes open_interest per contract.
// Works from datacenter IPs with browser-like headers (Yahoo blocks Render).
async function fetchOptionsWallsCboe(symbol) {
  const res = await httpsGetWithCookies(
    `https://cdn-api.cboe.com/api/global/delayed_quotes/options/${encodeURIComponent(symbol)}.json`,
    {
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
      Accept: "application/json",
      Referer: `https://www.cboe.com/delayed_quotes/${symbol}/quote_table`,
    });
  if (res.status !== 200) throw new Error(`CBOE ${res.status} body=${(res.body||"").slice(0,80)}`);
  const json = JSON.parse(res.body);
  const contracts = json?.data?.options || [];
  if (!contracts.length) throw new Error("CBOE empty chain for " + symbol);
  const spot = json.data.current_price ?? null;
  // OCC symbol: ROOT + YYMMDD + C/P + strike*1000 (8 digits)
  const parsed = [];
  for (const o of contracts) {
    const m = String(o.option || "").match(/(\d{6})([CP])(\d{8})$/);
    if (!m) continue;
    parsed.push({
      expiry: `20${m[1].slice(0,2)}-${m[1].slice(2,4)}-${m[1].slice(4,6)}`,
      type: m[2], strike: parseInt(m[3], 10) / 1000,
      oi: o.open_interest || 0, vol: o.volume || 0,
    });
  }
  if (!parsed.length) throw new Error("CBOE unparseable chain for " + symbol);
  const today = new Date().toISOString().slice(0, 10);
  const expiries = [...new Set(parsed.map(o => o.expiry))].sort();
  const expiry = expiries.find(e => e >= today) || expiries[0];
  const chain = parsed.filter(o => o.expiry === expiry);
  const agg = (type) => {
    const map = new Map();
    for (const o of chain.filter(x => x.type === type)) {
      const cur = map.get(o.strike) || { strike: o.strike, oi: 0, vol: 0 };
      cur.oi += o.oi; cur.vol += o.vol; map.set(o.strike, cur);
    }
    return [...map.values()];
  };
  const calls = agg("C"), puts = agg("P");
  const callWall = calls.filter(c => spot == null || c.strike >= spot).sort((a, b) => b.oi - a.oi)[0] || null;
  const putWall = puts.filter(x => spot == null || x.strike <= spot).sort((a, b) => b.oi - a.oi)[0] || null;
  const strikes = [...new Set([...calls, ...puts].map(o => o.strike))].sort((a, b) => a - b);
  let maxPain = null, bestPain = Infinity;
  for (const k of strikes) {
    let pain = 0;
    for (const c of calls) if (k > c.strike) pain += (k - c.strike) * c.oi;
    for (const x of puts) if (k < x.strike) pain += (x.strike - k) * x.oi;
    if (pain < bestPain) { bestPain = pain; maxPain = k; }
  }
  const totalCallOi = calls.reduce((s, c) => s + c.oi, 0);
  const totalPutOi = puts.reduce((s, x) => s + x.oi, 0);
  const byStrike = strikes.map(k => ({
    strike: k,
    callOi: calls.find(c => c.strike === k)?.oi || 0,
    putOi: puts.find(x => x.strike === k)?.oi || 0,
  }));
  const pct = (v) => (spot && v != null) ? +(((v - spot) / spot) * 100).toFixed(2) : null;
  return {
    symbol, spot, expiry,
    callWall: callWall ? { strike: callWall.strike, oi: callWall.oi, distPct: pct(callWall.strike) } : null,
    putWall: putWall ? { strike: putWall.strike, oi: putWall.oi, distPct: pct(putWall.strike) } : null,
    maxPain, maxPainDistPct: pct(maxPain),
    putCallOiRatio: totalCallOi ? +(totalPutOi / totalCallOi).toFixed(2) : null,
    totalCallOi, totalPutOi,
    thinLiquidity: (totalCallOi + totalPutOi) < 5000,
    topStrikes: [...byStrike].sort((a, b) => (b.callOi + b.putOi) - (a.callOi + a.putOi)).slice(0, 8).sort((a, b) => a.strike - b.strike),
    asOf: new Date().toISOString(), source: "CBOE delayed quotes",
  };
}

const optionsCache = new Map(); // symbol -> { at, data }
async function fetchOptionsWalls(symbol) {
  const cached = optionsCache.get(symbol);
  if (cached && Date.now() - cached.at < 15 * 60 * 1000) return { ...cached.data, cached: true };
  try {
    let data = null, lastErr = null;
    try { data = await fetchOptionsWallsCboe(symbol); } catch (e) { lastErr = e; }
    for (let attempt = 0; attempt < 2 && !data; attempt++) {
      try {
        const s = await getYahooSession(attempt > 0);
        let res = await httpsGetWithCookies(
          `https://query2.finance.yahoo.com/v7/finance/options/${encodeURIComponent(symbol)}?crumb=${encodeURIComponent(s.crumb)}`,
          { Cookie: s.cookie });
        if (res.status !== 200) {
          res = await httpsGetWithCookies(
            `https://query1.finance.yahoo.com/v7/finance/options/${encodeURIComponent(symbol)}?crumb=${encodeURIComponent(s.crumb)}`,
            { Cookie: s.cookie });
        }
        if (res.status !== 200) {
          res = await httpsGetWithCookies(
            `https://query2.finance.yahoo.com/v7/finance/options/${encodeURIComponent(symbol)}`,
            { Cookie: s.cookie, Referer: "https://finance.yahoo.com/" });
        }
        if (res.status !== 200) throw new Error(`Yahoo options ${res.status} cookie=[${s.cookie.split(";").map(c=>c.split("=")[0].trim()).join(",")}] crumbLen=${s.crumb.length} body=${(res.body||"").slice(0,120)}`);
        const result = JSON.parse(res.body)?.optionChain?.result?.[0];
        if (!result || !result.options?.length) throw new Error("No listed options for " + symbol);
        const chain = result.options[0];
        const spot = result.quote?.regularMarketPrice ?? null;
        const calls = (chain.calls || []).map(o => ({ strike: o.strike, oi: o.openInterest || 0, vol: o.volume || 0 }));
        const puts = (chain.puts || []).map(o => ({ strike: o.strike, oi: o.openInterest || 0, vol: o.volume || 0 }));
        if (!calls.length && !puts.length) throw new Error("Empty options chain for " + symbol);
        const callWall = calls.filter(c => spot == null || c.strike >= spot).sort((a, b) => b.oi - a.oi)[0] || null;
        const putWall = puts.filter(p => spot == null || p.strike <= spot).sort((a, b) => b.oi - a.oi)[0] || null;
        // Max pain: strike minimizing total intrinsic value paid to option holders
        const strikes = [...new Set([...calls, ...puts].map(o => o.strike))].sort((a, b) => a - b);
        let maxPain = null, bestPain = Infinity;
        for (const k of strikes) {
          let pain = 0;
          for (const c of calls) if (k > c.strike) pain += (k - c.strike) * c.oi;
          for (const p of puts) if (k < p.strike) pain += (p.strike - k) * p.oi;
          if (pain < bestPain) { bestPain = pain; maxPain = k; }
        }
        const totalCallOi = calls.reduce((s2, c) => s2 + c.oi, 0);
        const totalPutOi = puts.reduce((s2, p) => s2 + p.oi, 0);
        const byStrike = strikes.map(k => ({
          strike: k,
          callOi: calls.find(c => c.strike === k)?.oi || 0,
          putOi: puts.find(p => p.strike === k)?.oi || 0,
        }));
        const topStrikes = [...byStrike].sort((a, b) => (b.callOi + b.putOi) - (a.callOi + a.putOi)).slice(0, 8)
          .sort((a, b) => a.strike - b.strike);
        const pct = (v) => (spot && v != null) ? +(((v - spot) / spot) * 100).toFixed(2) : null;
        data = {
          symbol, spot,
          expiry: chain.expirationDate ? new Date(chain.expirationDate * 1000).toISOString().slice(0, 10) : null,
          callWall: callWall ? { strike: callWall.strike, oi: callWall.oi, distPct: pct(callWall.strike) } : null,
          putWall: putWall ? { strike: putWall.strike, oi: putWall.oi, distPct: pct(putWall.strike) } : null,
          maxPain, maxPainDistPct: pct(maxPain),
          putCallOiRatio: totalCallOi ? +(totalPutOi / totalCallOi).toFixed(2) : null,
          totalCallOi, totalPutOi,
          thinLiquidity: (totalCallOi + totalPutOi) < 5000,
          topStrikes,
          asOf: new Date().toISOString(),
          source: "Yahoo Finance options (delayed)",
        };
      } catch (e) { lastErr = e; }
    }
    if (!data) { try { data = await fetchOptionsWallsNasdaq(symbol); } catch (e2) { throw new Error(diagError(lastErr) + " | " + diagError(e2)); } }
    optionsCache.set(symbol, { at: Date.now(), data });
    return data;
  } catch (e) {
    if (cached) return { ...cached.data, cached: true, stale: true, error: diagError(e) };
    return { symbol, error: diagError(e) };
  }
}

http.createServer(async (req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
  const p = url.parse(req.url, true);
  res.setHeader("Content-Type", "application/json");

  // GET /news?ticker=NVDA
  if (p.pathname === "/news" && req.method === "GET") {
    const ticker = (p.query.ticker || "AAPL").toUpperCase();
    try {
      const [fv, yf] = await Promise.allSettled([scrapeFinviz(ticker), scrapeYahoo(ticker)]);
      const finviz = fv.status === "fulfilled" ? fv.value : [];
      const yahoo  = yf.status === "fulfilled" ? yf.value : [];
      const errors = {};
      if (fv.status === "rejected") errors.finviz = diagError(fv.reason);
      if (yf.status === "rejected") errors.yahoo = diagError(yf.reason);
      const combined = [];
      for (let i = 0; i < Math.max(finviz.length, yahoo.length) && combined.length < 20; i++) {
        if (finviz[i]) combined.push({ ...finviz[i], sentiment: classify(finviz[i].headline) });
        if (yahoo[i])  combined.push({ ...yahoo[i],  sentiment: classify(yahoo[i].headline) });
      }
      res.writeHead(200);
      res.end(JSON.stringify({ ticker, count: combined.length, sources: { finviz: finviz.length, yahoo: yahoo.length }, errors, news: combined }));
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    return;
  }

  // GET /news/multi?tickers=NVDA,AAPL,TSLA
  // מושך חדשות לכמה מניות במקביל, מאחד לפיד אחד, מתייג כל פריט עם הטיקר שלו
  if (p.pathname === "/news/multi" && req.method === "GET") {
    const tickers = (p.query.tickers || "").split(",").map(s => s.toUpperCase().trim()).filter(Boolean);
    if (tickers.length === 0) {
      res.writeHead(400); res.end(JSON.stringify({ error: "No tickers provided" })); return;
    }
    try {
      const results = await Promise.allSettled(
        tickers.map(async (t) => {
          const [fv, yf] = await Promise.allSettled([scrapeFinviz(t), scrapeYahoo(t)]);
          const finviz = fv.status === "fulfilled" ? fv.value : [];
          const yahoo  = yf.status === "fulfilled" ? yf.value : [];
          const combined = [];
          for (let i = 0; i < Math.max(finviz.length, yahoo.length) && combined.length < 10; i++) {
            if (finviz[i]) combined.push({ ...finviz[i], ticker: t, sentiment: classify(finviz[i].headline) });
            if (yahoo[i])  combined.push({ ...yahoo[i],  ticker: t, sentiment: classify(yahoo[i].headline) });
          }
          return { ticker: t, news: combined, sources: { finviz: finviz.length, yahoo: yahoo.length } };
        })
      );

      const perTicker = {};
      let allNews = [];
      let totalFinviz = 0, totalYahoo = 0;

      results.forEach((r, i) => {
        const t = tickers[i];
        if (r.status === "fulfilled") {
          perTicker[t] = { count: r.value.news.length, sources: r.value.sources };
          allNews = allNews.concat(r.value.news);
          totalFinviz += r.value.sources.finviz;
          totalYahoo  += r.value.sources.yahoo;
        } else {
          perTicker[t] = { count: 0, sources: { finviz: 0, yahoo: 0 }, error: r.reason?.message };
        }
      });

      // אינטרליב — מערבב בין מניות במקום לקבץ לפי טיקר, כך שהפיד מרגיש "חי"
      const byTicker = {};
      allNews.forEach(n => { (byTicker[n.ticker] = byTicker[n.ticker] || []).push(n); });
      const interleaved = [];
      let more = true, idx = 0;
      while (more) {
        more = false;
        for (const t of tickers) {
          const arr = byTicker[t];
          if (arr && arr[idx]) { interleaved.push(arr[idx]); more = true; }
        }
        idx++;
      }

      res.writeHead(200);
      res.end(JSON.stringify({
        tickers,
        count: interleaved.length,
        sources: { finviz: totalFinviz, yahoo: totalYahoo },
        perTicker,
        news: interleaved,
      }));
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    return;
  }

  // GET /screener/breakout?float=u50&minPrice=1&minVolRatio=2&closeNearHighPct=10
  if (p.pathname === "/screener/breakout" && req.method === "GET") {
    try {
      const result = await runBreakoutScreener({
        float: p.query.float || "u50",
        minPrice: parseFloat(p.query.minPrice || "1"),
        closeNearHighPct: parseFloat(p.query.closeNearHighPct || "15"),
      });
      res.writeHead(200);
      res.end(JSON.stringify(result));
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    return;
  }

  // GET /screener/status — מצב הסריקה האוטומטית
  if (p.pathname === "/screener/status" && req.method === "GET") {
    res.writeHead(200);
    res.end(JSON.stringify({
      build: BUILD,
      autoScan: true,
      scanIntervalMinutes: CONFIG.scanIntervalMs / 60000,
      marketOpenNow: isUsMarketHours(),
      lastScan: CONFIG.lastScan,
      seenToday: CONFIG.seenCandidates,
      telegramConfigured: !!(CONFIG.telegram.token && CONFIG.telegram.chatId),
      emailConfigured: !!(CONFIG.gmail.user && CONFIG.gmail.pass && CONFIG.alertTo),
      diagnostics: DIAG,
    }));
    return;
  }

  // POST /screener/scan-now — סריקה מיידית ידנית (דורש טוקן אם הוגדר)
  if (p.pathname === "/screener/scan-now" && req.method === "POST") {
    if (!requireToken(req, res)) return;
    try {
      const result = await autoScanBreakouts(true);
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    return;
  }

  // GET /journal — רשימת מעקב + סטטיסטיקות מצטברות
  if (p.pathname === "/journal" && req.method === "GET") {
    res.writeHead(200);
    res.end(JSON.stringify({ entries: CONFIG.journal, stats: journalStats() }));
    return;
  }

  // POST /journal/add — { ticker, company, price, change, volRatio, distFromHighPct }
  if (p.pathname === "/journal/add" && req.method === "POST") {
    if (!requireToken(req, res)) return;
    const body = await readBody(req);
    if (!body.ticker) { res.writeHead(400); res.end(JSON.stringify({ error: "ticker required" })); return; }
    const entry = addToJournal(body);
    saveState();
    res.writeHead(200);
    res.end(JSON.stringify({ ok: true, entry, duplicate: entry === null }));
    return;
  }

  // POST /journal/refresh — מעדכן ידנית את כל המועמדות הפתוחות (גם רץ אוטומטית כל פולינג)
  if (p.pathname === "/journal/refresh" && req.method === "POST") {
    if (!requireToken(req, res)) return;
    try {
      await refreshJournal();
      saveState();
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, entries: CONFIG.journal, stats: journalStats() }));
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    return;
  }

  // POST /journal/remove — { id }
  if (p.pathname === "/journal/remove" && req.method === "POST") {
    if (!requireToken(req, res)) return;
    const body = await readBody(req);
    CONFIG.journal = CONFIG.journal.filter(j => j.id !== body.id);
    saveState();
    res.writeHead(200);
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // GET /chart?ticker=NVDA&interval=1m&range=1d
  if (p.pathname === "/chart" && req.method === "GET") {
    const ticker   = (p.query.ticker   || "AAPL").toUpperCase();
    const interval = p.query.interval  || "1d";
    const range    = p.query.range     || "3mo";
    try {
      const data = await fetchPriceData(ticker, interval, range);
      // Compute MAs if requested
      const maPeriods = (p.query.ma || "").split(",").map(Number).filter(n => n > 0);
      const mas = {};
      if (maPeriods.length && data.candles.length) {
        const closes = data.candles.map(c => c.c);
        for (const period of maPeriods) {
          mas[period] = calcMA(closes, period);
        }
      }
      // MA stack check
      let maStack = null;
      if (maPeriods.length >= 2) {
        const closes = data.candles.map(c => c.c);
        maStack = checkMAStack(closes, maPeriods);
      }
      res.writeHead(200);
      res.end(JSON.stringify({ ...data, mas, maStack }));
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    return;
  }

  // GET /alerts/config
  if (p.pathname === "/alerts/config" && req.method === "GET") {
    res.writeHead(200);
    res.end(JSON.stringify({
      configured: !!(CONFIG.gmail.user && CONFIG.gmail.pass && CONFIG.alertTo),
      alertTo: CONFIG.alertTo ? CONFIG.alertTo.replace(/(.{2}).*(@.*)/, "$1***$2") : "",
      watchlist: CONFIG.watchlist,
      maConfigs: CONFIG.maConfigs,
      pollIntervalMinutes: CONFIG.pollIntervalMs / 60000,
      telegramConfigured: !!(CONFIG.telegram.token && CONFIG.telegram.chatId),
      tokenRequired: !!CONFIG.pulseToken,
      autoScan: { intervalMinutes: CONFIG.scanIntervalMs / 60000, marketOpenNow: isUsMarketHours(), lastScan: CONFIG.lastScan },
      diagnostics: DIAG,
    }));
    return;
  }

  // POST /alerts/config
  if (p.pathname === "/alerts/config" && req.method === "POST") {
    if (!requireToken(req, res)) return;
    const body = await readBody(req);
    if (body.gmail_user) CONFIG.gmail.user = body.gmail_user;
    if (body.gmail_pass) CONFIG.gmail.pass = body.gmail_pass;
    if (body.alert_to)   CONFIG.alertTo    = body.alert_to;
    if (Array.isArray(body.watchlist)) CONFIG.watchlist = body.watchlist.map(s => s.toUpperCase().trim());
    if (body.maConfigs) Object.assign(CONFIG.maConfigs, body.maConfigs);
    saveState();
    res.writeHead(200);
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // POST /alerts/test
  if (p.pathname === "/alerts/test" && req.method === "POST") {
    if (!requireToken(req, res)) return;
    const body = await readBody(req);
    const to = body.to || CONFIG.alertTo;
    if (!to || !CONFIG.gmail.user || !CONFIG.gmail.pass) {
      res.writeHead(400); res.end(JSON.stringify({ error: "Missing credentials" })); return;
    }
    try {
      await sendGmail(to, "🔔 PULSE — בדיקת התראה", buildNewsEmail("TEST", [{
        headline: "NVDA Surges to All-Time High After Record Earnings Beat",
        url: "https://finviz.com", time: new Date().toLocaleTimeString("en-US"), source: "PULSE Test", provider: "finviz",
      }]));
      res.writeHead(200); res.end(JSON.stringify({ ok: true, sent_to: to }));
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    return;
  }


  // GET /options/walls?symbols=SPY,QQQ,MRVL — קירות גמא ו-Max Pain
  if (p.pathname === "/options/walls" && req.method === "GET") {
    const symbols = (p.query.symbols || "SPY,QQQ").toUpperCase().split(",")
      .map(s => s.trim()).filter(s => /^[A-Z.\-]{1,10}$/.test(s)).slice(0, 6);
    const results = [];
    for (const sym of symbols) results.push(await fetchOptionsWalls(sym));
    res.writeHead(200); res.end(JSON.stringify({ results }));
    return;
  }

  res.writeHead(404); res.end(JSON.stringify({ error: "Not found" }));

}).listen(PORT, async () => {
  loadState();
  console.log(`\n✅  PULSE Server running on port ${PORT}`);
  console.log(`    (local: http://localhost:${PORT} | cloud: your Render URL)`);
  console.log(`    /news?ticker=NVDA`);
  console.log(`    /news/multi?tickers=NVDA,AAPL,TSLA`);
  console.log(`    /screener/breakout?float=u50&minPrice=1`);
  console.log(`    /journal  (GET) /journal/add /journal/refresh (POST)`);
  console.log(`    /chart?ticker=NVDA&interval=1m&range=1d&ma=5,9,20`);
  console.log(`    /alerts/config  /alerts/test\n`);
  if ((CONFIG.telegram.token && CONFIG.telegram.chatId) || (CONFIG.gmail.user && CONFIG.alertTo)) {
    console.log(`🔔 News alerts every ${CONFIG.pollIntervalMs / 1000}s | Watchlist: ${CONFIG.watchlist.join(", ")}`);
    await pollAndAlert();
    setInterval(pollAndAlert, CONFIG.pollIntervalMs);
  } else {
    console.log(`⚠️  News alerts OFF — set Telegram or Gmail env vars`);
  }
  // יומן המעקב מתעדכן כל 30 דקות, ללא תלות בהגדרות אימייל
  const JOURNAL_REFRESH_MS = 30 * 60 * 1000;
  setInterval(()=>{ refreshJournal().then(saveState).catch(e=>console.error("[JOURNAL]", e.message)); }, JOURNAL_REFRESH_MS);
  // סריקת פריצות אוטומטית כל 3 דקות בשעות מסחר ארה"ב (04:00–20:00 ET)
  console.log(`🔎  Auto breakout scan every ${CONFIG.scanIntervalMs / 60000} min during US hours | ` +
    `Telegram: ${CONFIG.telegram.token && CONFIG.telegram.chatId ? "ON" : "off"} | ` +
    `Write token: ${CONFIG.pulseToken ? "required" : "NOT set (writes open)"}`);
  autoScanBreakouts().catch(e => console.error("[SCAN]", e.message));
  // התראות דוחות: בדיקה בהפעלה (אחרי 20 שניות) וכל 6 שעות
  setTimeout(() => checkEarningsAlerts().catch(e => console.error("[EARNINGS]", e.message)), 20000);
  setInterval(() => checkEarningsAlerts().catch(e => console.error("[EARNINGS]", e.message)), 6 * 60 * 60 * 1000);
  setInterval(() => { autoScanBreakouts().catch(e => console.error("[SCAN]", e.message)); }, CONFIG.scanIntervalMs);
  // Keep-alive: Render חינמי נרדם אחרי ~15 דקות בלי תנועה נכנסת, ואז ה-setInterval
  // של הפולינג/סריקה לא רץ. פינג עצמי לכתובת הציבורית כל 10 דקות בשעות מסחר
  // ארה"ב (04:00–20:00 ET, ימי חול) משאיר את השרת ער כל עוד הוא כבר ער.
  // שים לב: זה לא מעיר שרת שכבר נרדם בלילה — לזה צריך פינג חיצוני בבוקר המסחר.
  const selfUrl = (process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
  if (selfUrl) {
    const keepAlive = async () => {
      if (!isUsMarketHours()) return;
      try {
        const res = await httpsGet(`${selfUrl}/screener/status`);
        DIAG.keepAlive.lastAt = new Date().toISOString();
        DIAG.keepAlive.lastStatus = res.status;
        DIAG.keepAlive.lastError = null;
      } catch (e) {
        DIAG.keepAlive.lastAt = new Date().toISOString();
        DIAG.keepAlive.lastError = diagError(e);
        console.error("[KEEPALIVE]", e.message);
      }
    };
    setInterval(keepAlive, 10 * 60 * 1000);
    console.log(`⏰  Keep-alive self-ping every 10 min during US hours → ${selfUrl}/screener/status`);
  } else {
    console.log("⏰  Keep-alive OFF — RENDER_EXTERNAL_URL not set");
  }
});
