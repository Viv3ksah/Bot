// Required Modules
const https = require('https');
const querystring = require('querystring');
const cheerio = require('cheerio');
const { performance } = require('perf_hooks');
const notifier = require('node-notifier');

// ================== GLOBAL STATE ==================
let isRunning = false;
let isRegistering = false;
let previousEtag = null; // 🔥 FIX 1: was missing

// ================== HTTPS AGENT ==================
const httpsAgent = new https.Agent({
  rejectUnauthorized: false,
  keepAlive: true,
  maxSockets: 200,
  maxFreeSockets: 50,
});

// ================== UTILS ==================
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getCommonHeaders() {
  return {
    "Host": "reg.exam.dtu.ac.in",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-GB,en-US;q=0.9,en;q=0.8",
    "Connection": "keep-alive",
    "DNT": "1",
  };
}

function extractAndMergeCookies(headers, currentCookies) {
  const setCookies = headers['set-cookie'];
  if (!setCookies) return currentCookies || '';

  const cookieMap = new Map(
    (currentCookies || '')
      .split('; ')
      .filter(Boolean)
      .map(c => c.split('='))
  );

  setCookies.forEach(c => {
    const [k, v] = c.split(';')[0].split('=');
    cookieMap.set(k, v);
  });

  return [...cookieMap.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

// ================== LOGIN ==================
async function automateLogin({ r, p }, ipAddress) {
  const { default: got } = await import('got');
  let cookies = "";

  try {
    let res = await got(`https://${ipAddress}/`, {
      headers: getCommonHeaders(),
      agent: { https: httpsAgent },
      throwHttpErrors: false,
    });

    cookies = extractAndMergeCookies(res.headers, cookies);

    const body = querystring.stringify({ roll_no: r, password: p });

    res = await got.post(`https://${ipAddress}/student/login`, {
      body,
      headers: { ...getCommonHeaders(), Cookie: cookies, "Content-Type": "application/x-www-form-urlencoded" },
      agent: { https: httpsAgent },
      throwHttpErrors: false,
    });

    cookies = extractAndMergeCookies(res.headers, cookies);

    const match = res.body.match(/\/student\/home\/([a-zA-Z0-9]+)/);
    if (!match) throw new Error("Login failed: hash not found");

    return { cookies, studentHash: match[1] };
  } catch (e) {
    console.error("LOGIN ERROR:", e.message);
    throw e;
  }
}

// ================== COURSE FETCH ==================
async function fetchCourseRegHTML(cookies, studentHash, ipAddress) {
  const { default: got } = await import('got');

  const res = await got(`https://${ipAddress}/student/courseRegistration/${studentHash}`, {
    headers: { ...getCommonHeaders(), Cookie: cookies },
    agent: { https: httpsAgent },
    throwHttpErrors: false,
  });

  if (res.statusCode !== 200) return null;
  return res.body;
}

async function fetchTrackedCourses(cookies, studentHash, ipAddress, courseCodes) {
  const html = await fetchCourseRegHTML(cookies, studentHash, ipAddress);
  if (!html) throw new Error("Failed to fetch course page");

  const $ = cheerio.load(html);
  const tracked = new Map();

  courseCodes.forEach(code => {
    const [cc, slot] = code.split(":");
    tracked.set(cc, slot);
  });

  const result = new Map();

  $("tr:not(.setHeader)").each((_, row) => {
    const tds = $(row).find("td");
    if (tds.length < 6) return;

    const code = $(tds[1]).text().trim();
    const slot = $(tds[3]).text().trim();
    const seats = parseInt($(tds[4]).text().trim(), 10) || 0;
    const action = $(tds[5]).find("form").attr("action");

    if (!action || !tracked.has(code) || tracked.get(code) !== slot) return;

    const hash = action.split('/').pop();
    result.set(hash, { courseCode: code, courseSlot: slot, seats });
  });

  if (!result.size) throw new Error("No matching courses found");
  return result;
}

// ================== REGISTER ==================
async function sendPostReq(cookies, studentHash, ipAddress, courseHash, csrf) {
  const { default: got } = await import('got');
  const start = performance.now();

  try {
    const res = await got.post(
      `https://${ipAddress}/student/courseRegister/${studentHash}/${courseHash}`,
      {
        headers: { ...getCommonHeaders(), Cookie: cookies },
        form: { _csrf: csrf },
        agent: { https: httpsAgent },
        throwHttpErrors: false,
      }
    );

    console.log(`POST latency: ${(performance.now() - start).toFixed(2)} ms`);

    if (res.statusCode === 302 || res.body.includes("success")) {
      notifier.notify({ title: "Course Registered", message: courseHash });
      return true;
    }
  } catch (e) {
    console.error("POST ERROR:", e.message);
  }

  return false;
}

// ================== MAIN LOOP ==================
async function handlerLogic(session, ipAddress, trackedCourses, autoLogin, credentials, callbacks) {
  const { default: got } = await import('got');

  while (isRunning) {
    let res;
    try {
      res = await got(`https://${ipAddress}/student/courseRegistration/${session.studentHash}`, {
        headers: { ...getCommonHeaders(), Cookie: session.cookies },
        agent: { https: httpsAgent },
        throwHttpErrors: false,
      });
    } catch {
      await delay(50);
      continue;
    }

    const etag = res.headers.etag;
    previousEtag = etag;

    const $ = cheerio.load(res.body);
    session.csrf = $('input[name="_csrf"]').val();

    for (const [hash, data] of trackedCourses) {
      if (!isRunning || isRegistering) break;

      if (data.seats > 0) {
        isRegistering = true;

        const ok = await sendPostReq(
          session.cookies,
          session.studentHash,
          ipAddress,
          hash,
          session.csrf
        );

        isRegistering = false; // 🔥 FIX 2

        if (ok) {
          trackedCourses.delete(hash);
          callbacks.onCourseRegistered?.(data);
        }
      }
    }

    if (!trackedCourses.size) break;
    await delay(200);
  }
}

// ================== API ==================
async function startAutomation(credentials, ipAddress, courseIdsToTrack, autoLogin, callbacks) {
  isRunning = true;
  try {
    const session = await automateLogin(credentials, ipAddress);
    const tracked = await fetchTrackedCourses(
      session.cookies,
      session.studentHash,
      ipAddress,
      courseIdsToTrack
    );

    await handlerLogic(session, ipAddress, tracked, autoLogin, credentials, callbacks);
  } catch (e) {
    callbacks.onError?.(e.message);
  } finally {
    isRunning = false;
    callbacks.onStop?.();
  }
}

function stopAutomation() {
  isRunning = false;
}

module.exports = { startAutomation, stopAutomation };
