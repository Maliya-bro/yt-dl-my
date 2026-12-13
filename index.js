import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const HEADERS = {
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9,si;q=0.8",
  "Content-Type": "application/json",
  "Origin": "https://ytshortdown.com",
  "Referer": "https://ytshortdown.com/",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
};

function findLocalChromePath() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(os.homedir(), "AppData\\Local\\Google\\Chrome\\Application\\chrome.exe"),
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

export async function getRandomCdn() {
  const res = await fetch("https://media.savetube.vip/api/random-cdn", {
    method: "GET",
    headers: HEADERS,
  });
  if (!res.ok) throw new Error(`random-cdn failed: HTTP ${res.status}`);
  const data = await res.json();
  if (!data?.cdn) throw new Error(`No CDN in response: ${JSON.stringify(data)}`);
  return String(data.cdn).replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

function getWorkerUrls() {
  const raw = process.env.WORKER_URLS || "";
  return raw
    .split(",")
    .map((u) => u.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

function splitIntoChunks(items, numChunks) {
  const chunks = Array.from({ length: Math.max(1, numChunks) }, () => []);
  items.forEach((item, idx) => {
    chunks[idx % chunks.length].push(item);
  });
  return chunks.filter((c) => c.length > 0);
}

async function closeAdTabs(context, workerPages) {
  const allowed = new Set(workerPages);
  for (const p of context.pages()) {
    if (!allowed.has(p) && !p.isClosed()) {
      try {
        await p.close();
      } catch {}
    }
  }
}

async function submitUrlAndWaitFormats(page, videoUrl) {
  let infoReceived = false;
  page.on("response", async (res) => {
    try {
      const u = res.url();
      if (u.includes("/v2/info") && res.request().method() === "POST") {
        const json = await res.json();
        if (json?.status && json?.data) {
          infoReceived = true;
        }
      }
    } catch {}
  });

  await page.goto("https://ytshortdown.com/", { waitUntil: "domcontentloaded" });

  const inputEl = page
    .locator("input[type='search'], input[type='url'], #shorts-url, input")
    .first();
  await inputEl.waitFor({ state: "visible" });
  await inputEl.fill(videoUrl);
  await inputEl.dispatchEvent("input");
  await inputEl.dispatchEvent("change");

  const actionBtn = page
    .locator("button:has-text('Download'), button:has-text('Fetch'), button[type='submit']")
    .first();

  if (await actionBtn.count()) {
    await actionBtn.waitFor({ state: "visible" });
    await actionBtn.click({ force: true });
  } else {
    await inputEl.press("Enter");
  }

  await page.waitForTimeout(800);
  if (!infoReceived && !page.isClosed()) {
    await inputEl.press("Enter");
  }

  const start = Date.now();
  while (!page.isClosed() && Date.now() - start < 20000) {
    const count = await page.locator("#downloadSection fieldset label").count();
    if (count > 0) break;
    await page.waitForTimeout(200);
  }

  if (page.isClosed()) {
    throw new Error("Page closed while waiting for formats.");
  }

  await page.waitForTimeout(250);

  return await page.evaluate(() => {
    const h2 = document.querySelector("#downloadSection h2");
    const durP = document.querySelector("#downloadSection h2 + p");
    const title = h2 ? h2.textContent.trim() : "Unknown";
    const duration = durP ? durP.textContent.trim() : "";

    const labels = [...document.querySelectorAll("#downloadSection fieldset label")];
    const options = labels.map((lbl, idx) => {
      const radio = lbl.querySelector("input[type='radio']");
      const fullText = (lbl.innerText || lbl.textContent || "").trim();
      const isAudio = /mp3|kbps/i.test(fullText);
      const kind = isAudio ? "MP3" : "MP4";
      const labelClean = fullText
        .replace(/\b(MP4|MP3)\b/gi, "")
        .replace(/\s+/g, " ")
        .trim();

      return {
        index: idx,
        label: labelClean || fullText,
        kind,
        value: radio?.value || "",
      };
    });

    return { title, duration, options };
  });
}

async function ensureFormatListVisible(page, videoUrl) {
  const target = page.locator("#downloadSection fieldset label").first();
  if (await target.isVisible().catch(() => false)) {
    return;
  }

  const resetBtn = page
    .locator(
      "#downloadSection button:has-text('another'), #downloadSection button:has-text('Another'), #downloadSection button:has-text('format'), #downloadSection button:has-text('Format'), #downloadSection button:has-text('Back')"
    )
    .first();

  if (await resetBtn.count()) {
    await resetBtn.click({ force: true }).catch(() => {});
    await page.waitForTimeout(300);
  }

  if (await target.isVisible().catch(() => false)) {
    return;
  }

  await submitUrlAndWaitFormats(page, videoUrl);
}

async function triggerFormatOnPage(page, context, workerPages, videoUrl, formatIndex) {
  let latestDownloadApiUrl = null;

  page.on("response", async (res) => {
    try {
      const u = res.url();
      if (u.includes("/download") && res.request().method() === "POST") {
        const j = await res.json();
        const dl = j?.data?.downloadUrl || j?.downloadUrl || j?.url;
        if (dl && typeof dl === "string" && dl.startsWith("http")) {
          latestDownloadApiUrl = dl;
        }
      }
    } catch {}
  });

  await ensureFormatListVisible(page, videoUrl);

  const targetLabel = page.locator("#downloadSection fieldset label").nth(formatIndex);
  await targetLabel.waitFor({ state: "visible", timeout: 15000 });
  await targetLabel.click({ force: true });
  await page.waitForTimeout(150);

  const getLinkBtn = page
    .locator("#downloadSection button:has-text('Get Link'), #downloadSection button")
    .first();
  await getLinkBtn.click({ force: true });

  await page.waitForTimeout(350);
  await closeAdTabs(context, workerPages);

  const startDl = Date.now();
  while (!page.isClosed() && Date.now() - startDl < 60000) {
    await closeAdTabs(context, workerPages);

    if (latestDownloadApiUrl) {
      return { url: latestDownloadApiUrl, error: null };
    }

    const domResult = await page.evaluate(() => {
      const section = document.querySelector("#downloadSection");
      const alertEl = section?.querySelector("[role='alert']");
      const alertText = alertEl ? alertEl.textContent.trim() : "";
      const a = section?.querySelector("a[href]");
      const href = a ? a.getAttribute("href") : null;
      return { href, alertText };
    });

    if (domResult.href && domResult.href.startsWith("http")) {
      return { url: domResult.href, error: null };
    }

    if (domResult.alertText) {
      return { url: null, error: domResult.alertText };
    }

    await page.waitForTimeout(250);
  }

  return {
    url: null,
    error: page.isClosed() ? "Page closed" : "Timed out (60s)",
  };
}

async function launchBrowserContext(headless) {
  const executablePath = findLocalChromePath();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-worker-"));

  const launchOpts = {
    headless,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--renderer-process-limit=2",
    ],
  };
  if (executablePath) {
    launchOpts.executablePath = executablePath;
  }

  const context = await chromium.launchPersistentContext(userDataDir, launchOpts);
  const workerPages = [];

  context.on("page", async (newPage) => {
    try {
      await newPage.waitForTimeout(100);
      if (!workerPages.includes(newPage) && !newPage.isClosed()) {
        await newPage.close();
      }
    } catch {}
  });

  return { context, userDataDir, workerPages };
}

async function closeBrowserContext(context, userDataDir) {
  try {
    await context.close();
  } catch {}
  try {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  } catch {}
}

export async function fetchFormatsMetadata(videoUrl, options = {}) {
  const isServerEnv = Boolean(process.env.PORT || process.env.RAILWAY_ENVIRONMENT);
  const headless =
    typeof options.headless === "boolean"
      ? options.headless
      : isServerEnv || process.env.HEADLESS === "true";

  const { context, userDataDir, workerPages } = await launchBrowserContext(headless);
  try {
    const firstPage = context.pages()[0] || (await context.newPage());
    firstPage.setDefaultTimeout(25000);
    workerPages.push(firstPage);
    return await submitUrlAndWaitFormats(firstPage, videoUrl);
  } finally {
    await closeBrowserContext(context, userDataDir);
  }
}

export async function extractSpecificFormatIndices(videoUrl, targetIndices, options = {}) {
  const isServerEnv = Boolean(process.env.PORT || process.env.RAILWAY_ENVIRONMENT);
  const headless =
    typeof options.headless === "boolean"
      ? options.headless
      : isServerEnv || process.env.HEADLESS === "true";

  const maxTabs = Math.max(1, Math.min(4, Number(options.maxTabs) || 2));
  const uniqueIndices = [...new Set(targetIndices)]
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n >= 0);

  if (!uniqueIndices.length) {
    return { title: "Unknown", duration: "", formats: [] };
  }

  const { context, userDataDir, workerPages } = await launchBrowserContext(headless);
  try {
    const firstPage = context.pages()[0] || (await context.newPage());
    firstPage.setDefaultTimeout(25000);
    workerPages.push(firstPage);

    const baseInfo = await submitUrlAndWaitFormats(firstPage, videoUrl);
    if (!baseInfo.options.length) {
      throw new Error("Quality options hamu une na.");
    }

    const validIndices = uniqueIndices.filter((idx) => idx < baseInfo.options.length);
    const tabsToOpen = Math.min(maxTabs, validIndices.length);

    while (workerPages.length < tabsToOpen) {
      const p = await context.newPage();
      p.setDefaultTimeout(25000);
      workerPages.push(p);
    }

    await Promise.all(
      workerPages.slice(1).map((p) => submitUrlAndWaitFormats(p, videoUrl))
    );

    await closeAdTabs(context, workerPages);

    const resultsMap = new Map();

    for (let startIdx = 0; startIdx < validIndices.length; startIdx += workerPages.length) {
      const batch = [];
      for (let t = 0; t < workerPages.length; t++) {
        const pos = startIdx + t;
        if (pos >= validIndices.length) break;

        const fmtIdx = validIndices[pos];
        const opt = baseInfo.options[fmtIdx];
        const page = workerPages[t];

        if (typeof options.onProgress === "function") {
          options.onProgress(pos + 1, validIndices.length, opt, t + 1);
        }

        batch.push(
          triggerFormatOnPage(page, context, workerPages, videoUrl, fmtIdx).then((res) => {
            resultsMap.set(fmtIdx, {
              index: fmtIdx,
              quality: opt.label,
              type: opt.kind,
              url: res.url,
              error: res.error,
            });
          })
        );
      }
      await Promise.all(batch);
    }

    return {
      title: baseInfo.title,
      duration: baseInfo.duration,
      formats: validIndices.map((idx) => resultsMap.get(idx)),
    };
  } finally {
    await closeBrowserContext(context, userDataDir);
  }
}

async function fetchMetadataFromFirstWorkerOrLocal(videoUrl, workerUrls, secret) {
  // පළවෙනි worker එකෙන් dummy/empty indices call එකක් නැතුව, worker එකක් respond කරනවද බලන්න:
  // දැනට තියෙන workers වල /api/worker/extract එකට indices: [0] යැව්වම title/duration/formats එනවා;
  // නැත්නම් local fetchFormatsMetadata fallback වෙනවා.
  const firstWorker = workerUrls[0];
  try {
    const resp = await fetch(`${firstWorker}/api/worker/extract`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(secret ? { "x-worker-secret": secret } : {}),
      },
      body: JSON.stringify({
        url: videoUrl,
        indices: [0],
        maxTabs: 1,
      }),
    });
    if (resp.ok) {
      const json = await resp.json();
      if (json?.success && json.title) {
        return {
          title: json.title,
          duration: json.duration || "",
          firstItem: json.formats?.[0] || null,
        };
      }
    }
  } catch {}

  const localMeta = await fetchFormatsMetadata(videoUrl, { headless: true });
  return {
    title: localMeta.title,
    duration: localMeta.duration || "",
    options: localMeta.options || [],
    firstItem: null,
  };
}

/**
 * mediaType: "all" | "audio" | "video"
 */
export async function getShortDownloadLinks(videoUrl, options = {}) {
  const isServerEnv = Boolean(process.env.PORT || process.env.RAILWAY_ENVIRONMENT);
  const headless =
    typeof options.headless === "boolean"
      ? options.headless
      : isServerEnv || process.env.HEADLESS === "true";

  const mediaType = String(options.mediaType || "all").toLowerCase();
  const maxTabs = Math.max(1, Math.min(7, Number(options.maxTabs) || (isServerEnv ? 2 : 7)));
  const workerUrls = Array.isArray(options.workerUrls) ? options.workerUrls : getWorkerUrls();
  const tabsPerWorker = Math.max(1, Math.min(4, Number(options.tabsPerWorker) || 2));

  const effectiveTabs = mediaType === "audio" ? 1 : maxTabs;
  const effectiveTabsPerWorker = mediaType === "audio" ? 1 : tabsPerWorker;

  if (workerUrls.length > 0) {
    const secret = process.env.WORKER_SECRET || "";
    const meta = await fetchFormatsMetadata(videoUrl, { headless: true });
    if (!meta.options.length) {
      throw new Error("Quality options hamu une na.");
    }

    const filteredOptions = meta.options.filter((opt) => {
      if (mediaType === "audio") return opt.kind === "MP3";
      if (mediaType === "video") return opt.kind === "MP4";
      return true;
    });

    if (!filteredOptions.length) {
      throw new Error(`No ${mediaType.toUpperCase()} formats found for this video.`);
    }

    const targetIndices = filteredOptions.map((o) => o.index);
    const activeWorkersCount = Math.min(workerUrls.length, targetIndices.length);
    const chunks = splitIntoChunks(targetIndices, activeWorkersCount);
    const resultsByIndex = new Map();
    const failedIndices = [];

    await Promise.all(
      chunks.map(async (chunkIndices, i) => {
        const targetWorkerUrl = workerUrls[i % workerUrls.length];
        const endpoint = `${targetWorkerUrl}/api/worker/extract`;

        try {
          const resp = await fetch(endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(secret ? { "x-worker-secret": secret } : {}),
            },
            body: JSON.stringify({
              url: videoUrl,
              indices: chunkIndices,
              maxTabs: effectiveTabsPerWorker,
            }),
          });

          if (!resp.ok) {
            throw new Error(`Worker HTTP ${resp.status}`);
          }

          const payload = await resp.json();
          if (!payload?.success || !Array.isArray(payload.formats)) {
            throw new Error(payload?.error || "Invalid worker response");
          }

          for (const item of payload.formats) {
            if (typeof item.index === "number") {
              resultsByIndex.set(item.index, {
                quality: item.quality,
                type: item.type,
                url: item.url || null,
                error: item.error || null,
                worker: targetWorkerUrl,
              });
            }
          }

          for (const idx of chunkIndices) {
            const existing = resultsByIndex.get(idx);
            if (!existing || !existing.url) {
              failedIndices.push(idx);
            }
          }
        } catch (err) {
          if (typeof options.onStatus === "function") {
            options.onStatus(`Worker ${targetWorkerUrl} failed (${err.message}), queuing fallback...`);
          }
          failedIndices.push(...chunkIndices);
        }
      })
    );

    const missingUnique = [...new Set(failedIndices)].filter((idx) => {
      const existing = resultsByIndex.get(idx);
      return !existing || !existing.url;
    });

    if (missingUnique.length > 0) {
      const fallbackData = await extractSpecificFormatIndices(videoUrl, missingUnique, {
        headless: true,
        maxTabs: effectiveTabsPerWorker,
      });
      for (const item of fallbackData.formats) {
        resultsByIndex.set(item.index, {
          quality: item.quality,
          type: item.type,
          url: item.url || null,
          error: item.error || null,
          worker: "local-fallback",
        });
      }
    }

    const finalFormats = filteredOptions.map((opt) => {
      return (
        resultsByIndex.get(opt.index) || {
          quality: opt.label,
          type: opt.kind,
          url: null,
          error: "Not extracted",
        }
      );
    });

    return {
      title: meta.title,
      duration: meta.duration,
      formats: finalFormats,
    };
  }

  // Single-server mode
  const { context, userDataDir, workerPages } = await launchBrowserContext(headless);

  try {
    const firstPage = context.pages()[0] || (await context.newPage());
    firstPage.setDefaultTimeout(25000);
    workerPages.push(firstPage);

    const baseInfo = await submitUrlAndWaitFormats(firstPage, videoUrl);
    if (!baseInfo.options.length) {
      throw new Error("Quality options hamu une na.");
    }

    const targetOptions = baseInfo.options.filter((opt) => {
      if (mediaType === "audio") return opt.kind === "MP3";
      if (mediaType === "video") return opt.kind === "MP4";
      return true;
    });

    if (!targetOptions.length) {
      throw new Error(`No ${mediaType.toUpperCase()} formats found for this video.`);
    }

    const totalTargets = targetOptions.length;
    const tabsToOpen = Math.min(effectiveTabs, totalTargets);

    while (workerPages.length < tabsToOpen) {
      const p = await context.newPage();
      p.setDefaultTimeout(25000);
      workerPages.push(p);
    }

    await Promise.all(
      workerPages.slice(1).map((p) => submitUrlAndWaitFormats(p, videoUrl))
    );

    await closeAdTabs(context, workerPages);

    const resultsByPos = new Array(totalTargets);

    for (let startIdx = 0; startIdx < totalTargets; startIdx += workerPages.length) {
      const batch = [];
      for (let t = 0; t < workerPages.length; t++) {
        const pos = startIdx + t;
        if (pos >= totalTargets) break;

        const opt = targetOptions[pos];
        const page = workerPages[t];

        batch.push(
          triggerFormatOnPage(page, context, workerPages, videoUrl, opt.index).then((res) => {
            resultsByPos[pos] = {
              quality: opt.label,
              type: opt.kind,
              url: res.url,
              error: res.error,
            };
          })
        );
      }

      await Promise.all(batch);
    }

    return {
      title: baseInfo.title,
      duration: baseInfo.duration,
      formats: resultsByPos,
    };
  } finally {
    await closeBrowserContext(context, userDataDir);
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString("utf8");
      if (body.length > 1_000_000) {
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

async function handleMediaRequest(req, res, reqUrl, mediaType) {
  const videoUrl = reqUrl.searchParams.get("url")?.trim();
  const tabsParam = Number.parseInt(reqUrl.searchParams.get("tabs") || "2", 10);
  const maxTabs = Number.isFinite(tabsParam) ? Math.max(1, Math.min(4, tabsParam)) : 2;
  const workerUrls = getWorkerUrls();

  if (!videoUrl) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ success: false, error: "Missing ?url=" }));
  }

  const t0 = Date.now();
  try {
    const cdnHost = await getRandomCdn();
    const data = await getShortDownloadLinks(videoUrl, {
      headless: true,
      mediaType,
      maxTabs,
      tabsPerWorker: maxTabs,
      workerUrls,
    });
    const elapsedSeconds = Number(((Date.now() - t0) / 1000).toFixed(1));

    if (mediaType === "audio") {
      const audioItem = data.formats[0] || null;
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify(
          {
            success: Boolean(audioItem?.url),
            mediaType: "audio",
            sourceUrl: videoUrl,
            cdnHost,
            workersUsed: workerUrls.length > 0 ? workerUrls : ["self"],
            elapsedSeconds,
            title: data.title,
            duration: data.duration,
            audio: audioItem,
            formats: data.formats,
          },
          null,
          2
        )
      );
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify(
        {
          success: true,
          mediaType,
          sourceUrl: videoUrl,
          cdnHost,
          workersUsed: workerUrls.length > 0 ? workerUrls : ["self"],
          elapsedSeconds,
          ...data,
        },
        null,
        2
      )
    );
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ success: false, error: err.message }));
  }
}

function startHttpServer(port) {
  let activeJob = false;
  const workerUrls = getWorkerUrls();

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (reqUrl.pathname === "/health" || reqUrl.pathname === "/") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          status: "ok",
          busy: activeJob,
          workersConfigured: workerUrls.length,
          workers: workerUrls,
          endpoints: {
            all: "/api/links?url=YOUTUBE_URL",
            audio: "/api/audio?url=YOUTUBE_URL",
            video: "/api/video?url=YOUTUBE_URL",
            workerExtract: "POST /api/worker/extract",
          },
        })
      );
    }

    if (reqUrl.pathname === "/api/worker/extract" && req.method === "POST") {
      const secret = process.env.WORKER_SECRET || "";
      if (secret && req.headers["x-worker-secret"] !== secret) {
        res.writeHead(401, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ success: false, error: "Unauthorized worker" }));
      }

      if (activeJob) {
        res.writeHead(429, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ success: false, error: "Worker busy" }));
      }

      activeJob = true;
      try {
        const body = await readJsonBody(req);
        const videoUrl = String(body.url || "").trim();
        const indices = Array.isArray(body.indices) ? body.indices : [];
        const maxTabs = Math.max(1, Math.min(4, Number(body.maxTabs) || 2));

        if (!videoUrl || !indices.length) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(
            JSON.stringify({ success: false, error: "Provide url and indices[]" })
          );
        }

        const data = await extractSpecificFormatIndices(videoUrl, indices, {
          headless: true,
          maxTabs,
        });

        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ success: true, ...data }, null, 2));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ success: false, error: err.message }));
      } finally {
        activeJob = false;
      }
    }

    if (
      reqUrl.pathname === "/api/links" ||
      reqUrl.pathname === "/api/audio" ||
      reqUrl.pathname === "/api/video"
    ) {
      if (activeJob) {
        res.writeHead(429, { "Content-Type": "application/json" });
        return res.end(
          JSON.stringify({ success: false, error: "Another job is already running." })
        );
      }

      activeJob = true;
      const mediaType =
        reqUrl.pathname === "/api/audio"
          ? "audio"
          : reqUrl.pathname === "/api/video"
          ? "video"
          : "all";

      try {
        await handleMediaRequest(req, res, reqUrl, mediaType);
      } finally {
        activeJob = false;
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false, error: "Not found" }));
  });

  server.listen(port, "0.0.0.0", () => {
    console.log(`Server running on port ${port}`);
  });
}

const currentFile = fileURLToPath(import.meta.url);
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile);

if (process.env.PORT) {
  startHttpServer(Number(process.env.PORT));
} else if (isDirectRun) {
  const rl = readline.createInterface({ input, output });
  try {
    const args = process.argv.slice(2);
    const useHeadless = args.includes("--headless");
    const tabsArg = args.find((a) => a.startsWith("--tabs="));
    const maxTabs = tabsArg ? Number.parseInt(tabsArg.split("=")[1], 10) || 7 : 7;
    const videoUrl = args.find((a) => !a.startsWith("--"))?.trim();

    const finalUrlInput =
      videoUrl || (await rl.question("YouTube Link eka danna: ")).trim();

    if (!finalUrlInput) {
      console.log("Link ekak dunne na.");
      process.exitCode = 1;
    } else {
      console.log(`\nStarting parallel tabs (${maxTabs} tabs)...`);
      const cdnHost = await getRandomCdn();
      const t0 = Date.now();

      const data = await getShortDownloadLinks(finalUrlInput, {
        headless: useHeadless,
        maxTabs,
        onStatus: (msg) => console.log(`[INFO] ${msg}`),
        onProgress: (idx, total, opt, tabNo) => {
          console.log(`[Tab ${tabNo}] [${idx}/${total}] Generating ${opt.label} (${opt.kind})...`);
        },
      });

      const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);

      const outputPayload = {
        sourceUrl: finalUrlInput,
        cdnHost,
        title: data.title,
        duration: data.duration,
        elapsedSeconds: Number(elapsedSec),
        formats: data.formats,
      };

      fs.writeFileSync("links.json", JSON.stringify(outputPayload, null, 2), "utf8");

      console.log("\n==========================================");
      console.log("Title    :", data.title);
      if (data.duration) console.log("Duration :", data.duration);
      console.log("CDN Host :", cdnHost);
      console.log("Time     :", `${elapsedSec}s`);
      console.log("==========================================\n");

      for (const item of data.formats) {
        console.log(`--- ${item.quality} (${item.type}) ---`);
        console.log(item.url ? item.url : `FAILED: ${item.error}\n`);
      }

      console.log("Saved to links.json");
    }
  } catch (err) {
    console.error("Error:", err.message);
    process.exitCode = 1;
  } finally {
    rl.close();
  }
}
