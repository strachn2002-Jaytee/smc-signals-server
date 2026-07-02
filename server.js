// ─────────────────────────────────────────────────────────────────────────────
// SMC SIGNALS SERVER
// Runs 24/7 on Render.com — connects to Deriv WebSocket, detects patterns,
// sends Web Push notifications to registered phones even when app is closed.
// ─────────────────────────────────────────────────────────────────────────────

const express   = require("express");
const cors      = require("cors");
const webpush   = require("web-push");
const WebSocket = require("ws");

const app  = express();
const PORT = process.env.PORT || 3001;

// ── VAPID setup (set these in Render environment variables) ───────────────────
const VAPID_PUBLIC_KEY  = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
const VAPID_EMAIL       = process.env.VAPID_EMAIL || "mailto:admin@smcsignals.app";

if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
  console.error("❌ VAPID keys missing. Set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY env vars.");
  console.error("   Run: node generate-keys.js to generate them.");
  process.exit(1);
}

webpush.setVapidDetails(VAPID_EMAIL, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

// ── In-memory subscription store ─────────────────────────────────────────────
// In production you'd use a database; for personal use memory is fine
// (subscriptions persist until server restarts, which is rare on Render)
let subscriptions = [];

// ── Express middleware ────────────────────────────────────────────────────────
app.use(cors({ origin: "*" }));
app.use(express.json());

// Health check
app.get("/", (req, res) => {
  res.json({
    status: "SMC Signals Server running",
    subscriptions: subscriptions.length,
    uptime: Math.floor(process.uptime()) + "s",
  });
});

// Expose VAPID public key to the React app
app.get("/vapid-public-key", (req, res) => {
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});

// Register a push subscription from the React app
app.post("/subscribe", (req, res) => {
  const subscription = req.body;
  if (!subscription || !subscription.endpoint) {
    return res.status(400).json({ error: "Invalid subscription" });
  }
  // Remove duplicate if already registered (same endpoint)
  subscriptions = subscriptions.filter(s => s.endpoint !== subscription.endpoint);
  subscriptions.push(subscription);
  console.log(`✅ New subscription registered. Total: ${subscriptions.length}`);
  res.status(201).json({ ok: true });
});

// Unregister
app.post("/unsubscribe", (req, res) => {
  const { endpoint } = req.body;
  subscriptions = subscriptions.filter(s => s.endpoint !== endpoint);
  console.log(`🗑 Subscription removed. Total: ${subscriptions.length}`);
  res.json({ ok: true });
});

// ── Push notification sender ──────────────────────────────────────────────────
async function sendPush(title, body, data = {}) {
  if (!subscriptions.length) return;
  const payload = JSON.stringify({ title, body, data });
  const failed  = [];
  await Promise.all(subscriptions.map(async (sub) => {
    try {
      await webpush.sendNotification(sub, payload);
    } catch (err) {
      console.error(`Push failed for ${sub.endpoint.slice(-20)}:`, err.statusCode || err.message);
      if (err.statusCode === 410 || err.statusCode === 404) {
        failed.push(sub.endpoint); // subscription expired — remove it
      }
    }
  }));
  subscriptions = subscriptions.filter(s => !failed.includes(s.endpoint));
}

// ── Deriv WebSocket constants ─────────────────────────────────────────────────
const WS_URL  = "wss://ws.binaryws.com/websockets/v3?app_id=1089";
const M15     = 900;
const H1      = 3600;

const SYMBOLS = [
  { id:"R_10",    label:"Volatility 10",       pip:3 },
  { id:"R_25",    label:"Volatility 25",       pip:3 },
  { id:"R_50",    label:"Volatility 50",       pip:4 },
  { id:"R_75",    label:"Volatility 75",       pip:4 },
  { id:"R_100",   label:"Volatility 100",      pip:2 },
  { id:"1HZ10V",  label:"Volatility 10 (1s)",  pip:3 },
  { id:"1HZ25V",  label:"Volatility 25 (1s)",  pip:3 },
  { id:"1HZ50V",  label:"Volatility 50 (1s)",  pip:4 },
  { id:"1HZ75V",  label:"Volatility 75 (1s)",  pip:4 },
  { id:"1HZ100V", label:"Volatility 100 (1s)", pip:2 },
  { id:"1HZ150V", label:"Volatility 150 (1s)", pip:2 },
  { id:"JD10",    label:"Jump 10",             pip:2 },
  { id:"JD25",    label:"Jump 25",             pip:2 },
  { id:"JD50",    label:"Jump 50",             pip:2 },
  { id:"JD75",    label:"Jump 75",             pip:2 },
  { id:"JD100",   label:"Jump 100",            pip:2 },
];

// ── Market state ──────────────────────────────────────────────────────────────
const markets = {};
SYMBOLS.forEach(s => {
  markets[s.id] = { candles:[], h1Candles:[], currentCandle:null, signal:null, buySignal:null };
});

// ── Analysis helpers (same logic as the React app) ───────────────────────────
function calcEMA(candles, period = 200) {
  if (candles.length < period) return null;
  const k = 2 / (period + 1);
  let ema = candles.slice(0, period).reduce((s, c) => s + c.close, 0) / period;
  for (let i = period; i < candles.length; i++) ema = candles[i].close * k + ema * (1 - k);
  return ema;
}

function checkH1BOS(h1) {
  if (h1.length < 10) return false;
  const r = h1.slice(-10);
  let sh = -Infinity;
  for (let i = 1; i < 5; i++) if (r[i].high > r[i-1].high && r[i].high > r[i+1].high) sh = Math.max(sh, r[i].high);
  if (sh === -Infinity) return false;
  let sl = Infinity;
  for (let i = 5; i < r.length-1; i++) if (r[i].low < r[i-1].low && r[i].low < r[i+1].low) sl = Math.min(sl, r[i].low);
  if (sl === Infinity) return false;
  return r[r.length-1].close < sl;
}

function checkH1BullishBOS(h1) {
  if (h1.length < 10) return false;
  const r = h1.slice(-10);
  let swingLow = Infinity;
  for (let i = 1; i < 5; i++) if (r[i].low < r[i-1].low && r[i].low < r[i+1].low) swingLow = Math.min(swingLow, r[i].low);
  if (swingLow === Infinity) return false;
  let swingHigh = -Infinity;
  for (let i = 5; i < r.length-1; i++) if (r[i].high > r[i-1].high && r[i].high > r[i+1].high) swingHigh = Math.max(swingHigh, r[i].high);
  if (swingHigh === -Infinity) return false;
  return r[r.length-1].close > swingHigh;
}

function isDowntrend(candles) {
  if (candles.length < 6) return false;
  const c = candles.slice(-6);
  return c[2].high < c[0].high && c[4].high < c[2].high && c[3].low < c[1].low && c[5].low < c[3].low;
}

function isUptrend(candles) {
  if (candles.length < 6) return false;
  const c = candles.slice(-6);
  return c[2].high > c[0].high && c[4].high > c[2].high && c[3].low > c[1].low && c[5].low > c[3].low;
}

function isInTradingSession() {
  const h = new Date().getUTCHours();
  return h >= 6 && h < 17;
}

function validateSweep(candles, swingHighVal, swingHighIdx, pip) {
  const post   = candles.slice(swingHighIdx + 1);
  if (post.length < 2) return null;
  const pipVal = Math.pow(10, -(pip || 2));
  const approach = candles.slice(Math.max(0, swingHighIdx-2), swingHighIdx+1);
  const bullishApproach = approach.filter(c => c.close > c.open).length;
  const approachScore   = bullishApproach >= 2 ? 2 : bullishApproach === 1 ? 1 : 0;
  if (approachScore === 0) return null;
  let sweepCandles = [], sweepHigh = swingHighVal;
  for (let i = 0; i < Math.min(post.length, 4); i++) {
    if (post[i].high > swingHighVal) { sweepCandles.push(post[i]); sweepHigh = Math.max(sweepHigh, post[i].high); }
    else break;
  }
  if (!sweepCandles.length) return null;
  const wickSize = sweepHigh - swingHighVal;
  if (wickSize < pipVal * 3) return null;
  const bodiesAbove = sweepCandles.filter(c => c.open > swingHighVal && c.close > swingHighVal).length;
  const sweepType   = sweepCandles.length >= 2 && bodiesAbove >= 1 ? "multi"
                    : bodiesAbove >= 1 ? "body_reject" : "wick";
  const afterSweep = post.slice(sweepCandles.length);
  if (!afterSweep.length) return null;
  if (afterSweep[0].close >= swingHighVal) return null;
  const rejectCandles  = afterSweep.slice(0, Math.min(3, afterSweep.length));
  let progressiveDrop  = 0;
  for (let i = 1; i < rejectCandles.length; i++) if (rejectCandles[i].close < rejectCandles[i-1].close) progressiveDrop++;
  const bearishRejects = rejectCandles.filter(c => c.close < c.open).length;
  const rejectionScore = bearishRejects + progressiveDrop;
  if (rejectionScore < 1) return null;
  let sweepScore = approachScore;
  sweepScore += sweepType==="multi"?3:sweepType==="body_reject"?2:1;
  sweepScore += wickSize > pipVal*10 ? 2 : wickSize > pipVal*5 ? 1 : 0;
  sweepScore += rejectionScore >= 2 ? 2 : 1;
  return { sweepHigh, sweepType, approachScore, rejectionScore, sweepScore };
}

function detectSellPattern(candles, h1Candles, pip) {
  if (candles.length < 22) return null;
  const recent    = candles.slice(-50);
  const ema200    = calcEMA(candles, 200);
  const emaFilter = ema200 !== null ? candles[candles.length-1].close < ema200 : true;
  const h1BOS     = checkH1BOS(h1Candles || []);
  const downtrend = isDowntrend(candles);
  let swingHighIdx=-1, swingHighVal=-Infinity;
  for (let i=recent.length-4; i>=2; i--) {
    if (recent[i].high>recent[i-1].high && recent[i].high>recent[i-2].high &&
        recent[i].high>recent[i+1].high && recent[i].high>recent[i+2].high) {
      swingHighVal=recent[i].high; swingHighIdx=i; break;
    }
  }
  if (swingHighIdx<0) return null;
  const sweep = validateSweep(recent, swingHighVal, swingHighIdx, pip);
  if (!sweep) return null;
  let sweepStartIdx = -1;
  for (let i = swingHighIdx+1; i < recent.length; i++) {
    if (recent[i].high > swingHighVal) { sweepStartIdx = i; break; }
  }
  if (sweepStartIdx < 0) return null;
  if ((recent.length - 1 - sweepStartIdx) > 6) return null;
  const last = recent[recent.length-1];
  if (last.close>=swingHighVal||last.close>=last.open) return null;
  const lastRange=last.high-last.low;
  if (lastRange>0&&(last.close-last.low)/lastRange>0.30) return null;
  const swingLow  = Math.min(...recent.slice(swingHighIdx,-1).map(c=>c.low));
  const bosBroken = last.close<swingLow;
  const inSession = isInTradingSession();
  let confidence=40;
  if (emaFilter)  confidence+=12; if (h1BOS)    confidence+=15;
  if (downtrend)  confidence+=8;  if (bosBroken)confidence+=10;
  if (inSession)  confidence+=5;
  confidence+=Math.min(15,sweep.sweepScore*1.5);
  confidence=Math.min(99,Math.round(confidence));
  const dp=pip||2, slDistance=sweep.sweepHigh-last.close;
  return {
    type:"SELL", confidence, sweepType:sweep.sweepType,
    entry:last.close.toFixed(dp), sl:sweep.sweepHigh.toFixed(dp),
    tp1:(last.close-slDistance).toFixed(dp), tp2:(last.close-slDistance*2).toFixed(dp),
  };
}

function detectBuyPattern(h1Candles, pip) {
  if (h1Candles.length < 15) return null;
  const recent    = h1Candles.slice(-15);
  const ema50h1   = calcEMA(h1Candles, 50);
  const emaFilter = ema50h1 !== null ? recent[recent.length-1].close > ema50h1 : true;
  const uptrend   = isUptrend(h1Candles);
  const h1BullBOS = checkH1BullishBOS(h1Candles);
  let momentumIdx=-1, momentumCandle=null;
  for (let i=recent.length-8; i<recent.length-3; i++) {
    if (i<0) continue;
    const c=recent[i], range=c.high-c.low;
    const closePos=range>0?(c.close-c.low)/range:0;
    if (c.close>c.open && closePos>=0.80 && range>(Math.pow(10,-(pip||2))*5)) {
      momentumIdx=i; momentumCandle=c;
    }
  }
  if (!momentumCandle) return null;
  const afterMomentum=recent.slice(momentumIdx+1);
  if (afterMomentum.length<2) return null;
  let retracementCandles=[];
  for (let i=0; i<Math.min(afterMomentum.length-1,3); i++) {
    if (afterMomentum[i].close<afterMomentum[i].open) retracementCandles.push(afterMomentum[i]);
    else break;
  }
  if (!retracementCandles.length||retracementCandles.length>3) return null;
  const supportLevel=momentumCandle.close;
  const retraceLow=Math.min(...retracementCandles.map(c=>c.low));
  if (retraceLow<momentumCandle.open) return null;
  const last=recent[recent.length-1], prev=recent[recent.length-2];
  const bounceCandle=afterMomentum.slice(retracementCandles.length).find(c=>{
    const range=c.high-c.low, closePos=range>0?(c.close-c.low)/range:0;
    return c.close>c.open&&closePos>=0.70;
  });
  if (!bounceCandle) return null;
  if (bounceCandle!==last&&bounceCandle!==prev) return null;
  if (bounceCandle.close<=supportLevel) return null;
  const inSession=isInTradingSession();
  let confidence=45;
  if (emaFilter)  confidence+=12; if (uptrend)   confidence+=10;
  if (h1BullBOS) confidence+=12; if (inSession) confidence+=5;
  if (retracementCandles.length===1) confidence+=8;
  const momRange=momentumCandle.high-momentumCandle.low;
  const momClosePos=momRange>0?(momentumCandle.close-momentumCandle.low)/momRange:0;
  if (momClosePos>=0.90) confidence+=7;
  confidence=Math.min(99,Math.round(confidence));
  const dp=pip||2, slDistance=bounceCandle.close-retraceLow;
  const momentumSize=momentumCandle.close-momentumCandle.open;
  return {
    type:"BUY", confidence,
    entry:bounceCandle.close.toFixed(dp), sl:retraceLow.toFixed(dp),
    tp1:(bounceCandle.close+slDistance).toFixed(dp),
    tp2:(bounceCandle.close+slDistance*2).toFixed(dp),
    tp3:(bounceCandle.close+momentumSize).toFixed(dp),
  };
}

// ── Signal state tracker (prevents duplicate notifications) ───────────────────
const activeSignals = {}; // symId → { sell: bool, buy: bool }
SYMBOLS.forEach(s => { activeSignals[s.id] = { sell: false, buy: false }; });

async function checkAndNotify(sym, candles, h1Candles) {
  const sell = detectSellPattern(candles, h1Candles, sym.pip);
  const buy  = detectBuyPattern(h1Candles, sym.pip);

  // SELL signal — fire notification only on rising edge (null → signal)
  if (sell && !activeSignals[sym.id].sell) {
    activeSignals[sym.id].sell = true;
    console.log(`📣 SELL signal: ${sym.label} | Entry ${sell.entry} | Conf ${sell.confidence}%`);
    await sendPush(
      `▼ SELL Signal — ${sym.label}`,
      `Entry ${sell.entry}  SL ${sell.sl}\nTP1 ${sell.tp1}  TP2 ${sell.tp2}\n${sell.sweepType} sweep · ${sell.confidence}% confidence`,
      { type:"SELL", symId:sym.id, symLabel:sym.label, ...sell }
    );
  } else if (!sell) {
    activeSignals[sym.id].sell = false; // reset so next signal fires again
  }

  // BUY signal
  if (buy && !activeSignals[sym.id].buy) {
    activeSignals[sym.id].buy = true;
    console.log(`📣 BUY signal: ${sym.label} | Entry ${buy.entry} | Conf ${buy.confidence}%`);
    await sendPush(
      `▲ BUY Signal — ${sym.label}`,
      `Entry ${buy.entry}  SL ${buy.sl}\nTP1 ${buy.tp1}  TP2 ${buy.tp2}  TP3 ${buy.tp3}\n${buy.confidence}% confidence`,
      { type:"BUY", symId:sym.id, symLabel:sym.label, ...buy }
    );
  } else if (!buy) {
    activeSignals[sym.id].buy = false;
  }
}

// ── Deriv WebSocket connection ────────────────────────────────────────────────
let derivWs   = null;
let reconnectTimeout = null;
let reconnectAttempts = 0;

function connectDeriv() {
  console.log("🔌 Connecting to Deriv WebSocket…");
  derivWs = new WebSocket(WS_URL);

  derivWs.on("open", () => {
    reconnectAttempts = 0;
    console.log("✅ Connected to Deriv WebSocket");

    SYMBOLS.forEach((sym, idx) => {
      // Subscribe to live ticks
      derivWs.send(JSON.stringify({ ticks: sym.id, subscribe: 1 }));
      // Fetch M15 history (250 candles to seed 200 EMA)
      derivWs.send(JSON.stringify({
        ticks_history: sym.id, adjust_start_time: 1,
        count: 250, end: "latest", granularity: M15, style: "candles",
      }));
      // Fetch H1 history
      derivWs.send(JSON.stringify({
        ticks_history: sym.id, adjust_start_time: 1,
        count: 50, end: "latest", granularity: H1, style: "candles",
        req_id: 9000 + idx,
      }));
    });
  });

  derivWs.on("message", async (data) => {
    try {
      const msg = JSON.parse(data);

      // H1 candle history
      if (msg.candles && msg.req_id >= 9000) {
        const sym = SYMBOLS[msg.req_id - 9000];
        if (!sym) return;
        markets[sym.id].h1Candles = msg.candles.map(c => ({
          time: c.epoch, open: parseFloat(c.open), high: parseFloat(c.high),
          low: parseFloat(c.low), close: parseFloat(c.close),
        }));
        return;
      }

      // M15 candle history
      if (msg.candles && msg.echo_req?.ticks_history) {
        const symId = msg.echo_req.ticks_history;
        const sym   = SYMBOLS.find(s => s.id === symId);
        if (!sym) return;
        markets[symId].candles = msg.candles.map(c => ({
          time: c.epoch, open: parseFloat(c.open), high: parseFloat(c.high),
          low: parseFloat(c.low), close: parseFloat(c.close),
        }));
        await checkAndNotify(sym, markets[symId].candles, markets[symId].h1Candles);
        return;
      }

      // Live tick — build current M15 candle
      if (msg.tick) {
        const { symbol, quote, epoch } = msg.tick;
        const sym = SYMBOLS.find(s => s.id === symbol);
        if (!sym) return;
        const m      = markets[symbol];
        const bucket = Math.floor(epoch / M15) * M15;
        let cur      = m.currentCandle;
        if (cur && cur.time === bucket) {
          cur = { ...cur, close: quote, high: Math.max(cur.high, quote), low: Math.min(cur.low, quote) };
        } else {
          if (cur) { m.candles = [...m.candles, cur].slice(-250); }
          cur = { time: bucket, open: quote, high: quote, low: quote, close: quote };
        }
        m.currentCandle = cur;
        const allCandles = [...m.candles, cur];
        await checkAndNotify(sym, allCandles, m.h1Candles);
      }
    } catch (err) {
      console.error("Message parse error:", err.message);
    }
  });

  derivWs.on("close", (code, reason) => {
    console.log(`⚠️  Deriv WS closed (${code}). Reconnecting…`);
    const delay = Math.min(30000, 2000 * Math.pow(2, reconnectAttempts++));
    reconnectTimeout = setTimeout(connectDeriv, delay);
  });

  derivWs.on("error", (err) => {
    console.error("Deriv WS error:", err.message);
  });
}

// Refresh H1 candles every hour to keep them current
setInterval(() => {
  if (!derivWs || derivWs.readyState !== WebSocket.OPEN) return;
  console.log("🔄 Refreshing H1 candle history…");
  SYMBOLS.forEach((sym, idx) => {
    derivWs.send(JSON.stringify({
      ticks_history: sym.id, adjust_start_time: 1,
      count: 50, end: "latest", granularity: H1, style: "candles",
      req_id: 9000 + idx,
    }));
  });
}, 60 * 60 * 1000);

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`🚀 SMC Signals Server running on port ${PORT}`);
  console.log(`📡 Monitoring ${SYMBOLS.length} pairs 24/7`);
  connectDeriv();
});

// Graceful shutdown
process.on("SIGTERM", () => {
  console.log("SIGTERM received — shutting down");
  if (derivWs) derivWs.close();
  if (reconnectTimeout) clearTimeout(reconnectTimeout);
  process.exit(0);
});