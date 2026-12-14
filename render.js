import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { startServer } from "./server.js";

/* ---------------------------------------------------------------------- */
/* الإعدادات (يمكن تغيير أي قيمة عبر متغيرات البيئة)                         */
/* ---------------------------------------------------------------------- */

function numberFromEnv(name, fallback) {
  const raw = process.env[name];

  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }

  const value = Number(raw);

  if (!Number.isFinite(value)) {
    throw new Error(`قيمة غير صالحة للمتغير ${name}: "${raw}"`);
  }

  return value;
}

const AVATAR_PATH = "./assets/avatar.glb";
const AUDIO_PATH = "./assets/audio.mp3";
const TEMP_FRAMES_DIR = "./temp_frames";
const DEBUG_DIR = "./debug";
const OUTPUT_PATH = "./output.mp4";

const CONFIG = {
  /*
   * دقة التصيير داخل المتصفح. تصيير WebGL على المعالج (SwiftShader) بطيء،
   * لذلك 720x1280 يعطي حركة أنعم من 1080x1920، ثم يُكبَّر الفيديو عند التصدير.
   * لتصيير مباشر بدقة كاملة: RENDER_WIDTH=1080 RENDER_HEIGHT=1920
   */
  renderWidth: numberFromEnv("RENDER_WIDTH", 720),
  renderHeight: numberFromEnv("RENDER_HEIGHT", 1280),

  outputWidth: numberFromEnv("OUTPUT_WIDTH", 1080),
  outputHeight: numberFromEnv("OUTPUT_HEIGHT", 1920),
  fps: numberFromEnv("FPS", 30),
  crf: numberFromEnv("CRF", 18),

  /* لقطات هادئة قبل بدء الكلام وبعد انتهائه */
  leadInMs: numberFromEnv("LEAD_IN_MS", 500),
  tailMs: numberFromEnv("TAIL_MS", 800),

  /*
   * ضبط دقيق للمزامنة بالمللي ثانية.
   * قيمة موجبة = الصوت يتأخر عن الصورة (استخدمها إن كان الصوت يسبق حركة الفم).
   * قيمة سالبة = الصوت يتقدم على الصورة. ابدأ بـ 0 ثم عدّل إن لزم.
   */
  syncAdjustMs: numberFromEnv("SYNC_ADJUST_MS", 0)
};

/* ---------------------------------------------------------------------- */
/* فحص الملفات                                                             */
/* ---------------------------------------------------------------------- */

function requireFile(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`الملف غير موجود: ${filePath}`);
  }

  if (fs.statSync(filePath).size === 0) {
    throw new Error(`الملف فارغ: ${filePath}`);
  }

  /* ملف Git LFS لم يُحمَّل فعليًا (مجرد مؤشر نصي صغير) */
  const descriptor = fs.openSync(filePath, "r");
  const head = Buffer.alloc(24);

  try {
    fs.readSync(descriptor, head, 0, head.length, 0);
  } finally {
    fs.closeSync(descriptor);
  }

  if (head.toString("ascii").startsWith("version https://git-lfs")) {
    throw new Error(
      `${filePath} هو مؤشر Git LFS وليس الملف الفعلي. ` +
      `تأكد من تفعيل lfs: true في خطوة checkout.`
    );
  }
}

function validateGlb(filePath) {
  const descriptor = fs.openSync(filePath, "r");
  const header = Buffer.alloc(12);

  try {
    fs.readSync(descriptor, header, 0, 12, 0);
  } finally {
    fs.closeSync(descriptor);
  }

  const magic = header.toString("ascii", 0, 4);
  const version = header.readUInt32LE(4);
  const declaredLength = header.readUInt32LE(8);
  const actualLength = fs.statSync(filePath).size;

  if (magic !== "glTF") {
    throw new Error(`${filePath} ليس ملف GLB صالحًا`);
  }

  if (version !== 2) {
    throw new Error(
      `${filePath} يستخدم GLB version ${version}، والمطلوب version 2`
    );
  }

  if (declaredLength > actualLength) {
    throw new Error(
      `${filePath} غير مكتمل: الحجم المعلن ${declaredLength}، ` +
      `والحجم الفعلي ${actualLength}`
    );
  }

  console.log(
    `GLB صالح: version=${version}, declared=${declaredLength}, actual=${actualLength}`
  );
}

/* ---------------------------------------------------------------------- */
/* التقاط الإطارات بتوقيتها الحقيقي                                          */
/* ---------------------------------------------------------------------- */

/**
 * بدل recordVideo (الذي يضغط الزمن عندما يكون الجهاز بطيئًا فيختل التزامن)،
 * نلتقط كل إطار عبر CDP screencast مع ختم زمنه الحقيقي، ثم نبني الفيديو من
 * هذه الأزمنة. بهذا يبقى التزامن صحيحًا حتى لو كان التصيير بطيئًا.
 */
async function startFrameCapture(context, page) {
  const cdp = await context.newCDPSession(page);
  const frames = [];

  cdp.on("Page.screencastFrame", async ({ data, metadata, sessionId }) => {
    const file = path.resolve(
      TEMP_FRAMES_DIR,
      `${String(frames.length).padStart(6, "0")}.jpg`
    );

    fs.writeFileSync(file, Buffer.from(data, "base64"));

    frames.push({
      file,
      ts: typeof metadata?.timestamp === "number"
        ? metadata.timestamp
        : Date.now() / 1000
    });

    await cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });

  await cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality: 92,
    maxWidth: CONFIG.renderWidth,
    maxHeight: CONFIG.renderHeight,
    everyNthFrame: 1
  });

  return {
    frames,
    async stop() {
      await cdp.send("Page.stopScreencast").catch(() => {});
      await cdp.detach().catch(() => {});
    }
  };
}

/**
 * يبني قائمة concat: كل إطار يُعرض من لحظة التقاطه حتى لحظة الإطار التالي.
 * الزمن 0 للفيديو = لحظة بدء الصوت ناقص leadIn.
 */
function buildConcatList({ frames, videoStartSec, videoEndSec }) {
  const sorted = [...frames].sort((x, y) => x.ts - y.ts);

  /* آخر إطار التُقط قبل بداية الفيديو يُعرض في أوله */
  let first = 0;

  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].ts <= videoStartSec) first = i;
  }

  const lines = ["ffconcat version 1.0"];
  let lastFile = null;
  let shown = 0;

  for (let i = first; i < sorted.length; i++) {
    const start = Math.max(sorted[i].ts, videoStartSec);
    const end = Math.min(
      i + 1 < sorted.length ? sorted[i + 1].ts : videoEndSec,
      videoEndSec
    );

    if (end - start <= 0.0005) continue;

    lines.push(`file '${sorted[i].file}'`);
    lines.push(`duration ${(end - start).toFixed(4)}`);
    lastFile = sorted[i].file;
    shown++;
  }

  if (!lastFile) {
    throw new Error("لا توجد إطارات ضمن نطاق الفيديو المطلوب");
  }

  /* مطلوب في ffconcat: تكرار آخر ملف حتى تُحتسب مدته */
  lines.push(`file '${lastFile}'`);

  return { text: lines.join("\n") + "\n", shown };
}

/* ---------------------------------------------------------------------- */
/* بناء الفيديو النهائي مع الصوت الأصلي                                      */
/* ---------------------------------------------------------------------- */

function buildVideo({ frames, audioStartSec, audioDurationSec }) {
  const leadInSec = CONFIG.leadInMs / 1000;
  const tailSec = CONFIG.tailMs / 1000;

  const videoStartSec = audioStartSec - leadInSec;
  const totalSec = leadInSec + audioDurationSec + tailSec;
  const videoEndSec = videoStartSec + totalSec;

  const { text, shown } = buildConcatList({
    frames,
    videoStartSec,
    videoEndSec
  });

  const listPath = path.resolve(TEMP_FRAMES_DIR, "frames.ffconcat");
  fs.writeFileSync(listPath, text);

  /* الصوت يبدأ بعد leadIn (مع ضبط المزامنة اليدوي) */
  let audioDelayMs = Math.round(CONFIG.leadInMs + CONFIG.syncAdjustMs);

  if (audioDelayMs < 0) {
    console.warn("SYNC_ADJUST_MS يتجاوز مدة lead-in، سيُستخدم 0.");
    audioDelayMs = 0;
  }

  console.log(
    `بناء الفيديو من ${shown} إطارًا | المدة ${totalSec.toFixed(2)} ثانية | ` +
    `تأخير الصوت ${audioDelayMs}ms`
  );

  const videoFilter = [
    `fps=${CONFIG.fps}`,
    `scale=${CONFIG.outputWidth}:${CONFIG.outputHeight}:flags=lanczos`,
    "format=yuv420p"
  ].join(",");

  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-hide_banner",
      "-f", "concat",
      "-safe", "0",
      "-i", listPath,
      "-i", AUDIO_PATH,
      "-map", "0:v:0",
      "-map", "1:a:0",
      "-vf", videoFilter,
      "-af", `adelay=${audioDelayMs}:all=1,apad`,
      "-t", totalSec.toFixed(3),
      "-c:v", "libx264",
      "-preset", "medium",
      "-crf", String(CONFIG.crf),
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "192k",
      "-ar", "44100",
      "-movflags", "+faststart",
      OUTPUT_PATH
    ],
    { stdio: "inherit" }
  );
}

/* ---------------------------------------------------------------------- */
/* التشغيل الرئيسي                                                          */
/* ---------------------------------------------------------------------- */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/*
 * يتأكد أن الشخصية تُرسم فعلًا (الإطارات تتزايد) قبل بدء التسجيل الفعلي.
 * بدون هذا الفحص كنا ننتج فيديو ثابتًا بصمت عندما يتعطل الرسم.
 */
async function assertAvatarIsRendering(page, pageErrors) {
  const before = await page.evaluate(() => window.avatarFrames);
  await sleep(2000);
  const after = await page.evaluate(() => window.avatarFrames);

  console.log(`إطارات مرسومة خلال ثانيتين: ${after - before}`);

  if (after - before < 2) {
    throw new Error(
      "الشخصية متجمدة: لا يتم رسم إطارات جديدة. " +
      (pageErrors.length
        ? `أول خطأ في الصفحة: ${pageErrors[0]}`
        : "لا توجد أخطاء JavaScript ظاهرة، تحقق من دعم WebGL.")
    );
  }
}

function isIgnorableRequest(url) {
  return url.endsWith("/favicon.ico") || url.startsWith("data:");
}

async function main() {
  requireFile(AVATAR_PATH);
  requireFile(AUDIO_PATH);
  validateGlb(AVATAR_PATH);

  for (const dir of [TEMP_FRAMES_DIR, DEBUG_DIR]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }

  const { server, url: serverUrl } = await startServer();
  const pageUrl = `${serverUrl}/public/index.html`;

  console.log(`الخادم المحلي: ${serverUrl}`);

  let browser = null;
  let context = null;
  let page = null;
  const pageErrors = [];

  try {
    browser = await chromium.launch({
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--enable-webgl",
        "--enable-unsafe-swiftshader",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--autoplay-policy=no-user-gesture-required"
      ]
    });

    context = await browser.newContext({
      viewport: {
        width: CONFIG.renderWidth,
        height: CONFIG.renderHeight
      },
      deviceScaleFactor: 1
    });

    page = await context.newPage();

    page.on("console", (message) => {
      console.log(`[Browser ${message.type()}] ${message.text()}`);
    });

    page.on("pageerror", (error) => {
      pageErrors.push(error.message || String(error));
      console.error("[Browser error]", error);
    });

    /*
     * فشل تحميل أي ملف (مثل مكتبة من CDN) يجعل الصفحة لا تعمل أصلًا،
     * وبدون هذا الفحص كنا سننتظر 180 ثانية قبل أن نكتشف المشكلة.
     */
    const fatalRequestError = new Promise((_, reject) => {
      page.on("requestfailed", (request) => {
        if (isIgnorableRequest(request.url())) return;

        reject(
          new Error(
            `فشل تحميل ${request.url()} (${request.failure()?.errorText})`
          )
        );
      });

      page.on("response", (response) => {
        if (response.status() < 400 || isIgnorableRequest(response.url())) {
          return;
        }

        reject(new Error(`HTTP ${response.status()} عند تحميل ${response.url()}`));
      });
    });

    fatalRequestError.catch(() => {});

    console.log("فتح صفحة الشخصية...");

    await page.goto(pageUrl, {
      waitUntil: "domcontentloaded",
      timeout: 120000
    });

    console.log("انتظار تحميل المجسم...");

    await Promise.race([
      page.waitForFunction(
        () => window.avatarReady === true || window.avatarError !== null,
        undefined,
        { timeout: 180000 }
      ),
      fatalRequestError
    ]);

    const avatarError = await page.evaluate(() => window.avatarError);

    if (avatarError) {
      throw new Error(`فشل تحميل الشخصية: ${avatarError}`);
    }

    await assertAvatarIsRendering(page, pageErrors);

    console.log("تم تحميل المجسم. بدء التقاط الإطارات...");

    const captureStartedAt = Date.now();
    const capture = await startFrameCapture(context, page);

    /* لقطات هادئة قبل بدء الكلام (تُقص منها leadIn بالتحديد لاحقًا) */
    await sleep(CONFIG.leadInMs + 300);

    const { duration, startedAt } = await page.evaluate(() =>
      window.startAudio()
    );

    if (!Number.isFinite(duration) || duration <= 0) {
      throw new Error(`مدة الصوت غير صالحة: ${String(duration)}`);
    }

    console.log(`بدأ الصوت. مدة الصوت: ${duration.toFixed(2)} ثانية`);

    /*
     * ننتظر داخل Node.js لا داخل المتصفح (لا نعتمد على onended)،
     * مع هامش صغير إضافي حتى لا يُقطع آخر المقطع.
     */
    await sleep(Math.ceil(duration * 1000) + CONFIG.tailMs + 400);

    await capture.stop();

    const captureSeconds = (Date.now() - captureStartedAt) / 1000;
    const captureFps = capture.frames.length / captureSeconds;

    console.log(
      `انتهى الصوت. الإطارات الملتقطة: ${capture.frames.length} ` +
      `(${captureFps.toFixed(1)} إطار/ثانية)`
    );

    if (captureFps < 8) {
      console.warn(
        "تحذير: معدل الالتقاط منخفض فسيبدو الفيديو متقطعًا (المزامنة تبقى صحيحة). " +
        "قلّل RENDER_WIDTH/RENDER_HEIGHT (مثل 540x960) أو استخدم runner أقوى."
      );
    }

    if (pageErrors.length >= 20) {
      throw new Error(
        `تكررت أخطاء الصفحة ${pageErrors.length} مرة أثناء التسجيل، ` +
        `فالفيديو غير صالح. أول خطأ: ${pageErrors[0]}`
      );
    }

    if (capture.frames.length < 10) {
      throw new Error(
        `عدد الإطارات الملتقطة قليل جدًا (${capture.frames.length}). ` +
        "التصيير شبه متوقف."
      );
    }

    await context.close();
    context = null;

    buildVideo({
      frames: capture.frames,
      audioStartSec: startedAt / 1000,
      audioDurationSec: duration
    });

    fs.rmSync(TEMP_FRAMES_DIR, { recursive: true, force: true });

    console.log(`تم إنشاء الفيديو بنجاح: ${OUTPUT_PATH}`);
  } catch (error) {
    if (page) {
      await page
        .screenshot({ path: `${DEBUG_DIR}/error.png` })
        .catch(() => {});
    }

    throw error;
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    server.closeAllConnections?.();
    server.close();
  }
}

main().catch((error) => {
  console.error("فشل إنشاء الفيديو:");
  console.error(error);
  process.exitCode = 1;
});
