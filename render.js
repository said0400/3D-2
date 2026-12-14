import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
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
const TEMP_VIDEO_DIR = "./temp_video";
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
   * قيمة موجبة = يتأخر الفيديو عن الصوت أكثر (الصوت يسبق الصورة).
   * قيمة سالبة = العكس. ابدأ بـ 0 ثم عدّل إن لزم.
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
/* دمج الفيديو المسجَّل مع الصوت الأصلي                                      */
/* ---------------------------------------------------------------------- */

/**
 * يقص الفيديو بحيث يبدأ قبل بدء الصوت بمقدار leadIn، ثم يدمجه مع الصوت.
 * هذا هو الإصلاح الأهم: التسجيل يبدأ فور فتح الصفحة (وقبل اكتمال تحميل
 * المجسم)، فلو دُمج الصوت من الثانية 0 لتأخر الفيديو عنه بمدة التحميل كلها.
 */
function muxVideo({ rawVideoPath, audioOffsetSec, audioDurationSec }) {
  const leadInSec = CONFIG.leadInMs / 1000;
  const tailSec = CONFIG.tailMs / 1000;

  const videoStartSec = Math.max(0, audioOffsetSec - leadInSec);
  const actualLeadInSec = audioOffsetSec - videoStartSec;
  const totalSec = actualLeadInSec + audioDurationSec + tailSec;

  console.log(
    `قص الفيديو من الثانية ${videoStartSec.toFixed(2)} ` +
    `(بدء الصوت عند ${audioOffsetSec.toFixed(2)}) | ` +
    `المدة النهائية ${totalSec.toFixed(2)} ثانية`
  );

  const videoFilter = [
    `scale=${CONFIG.outputWidth}:${CONFIG.outputHeight}:flags=lanczos`,
    `fps=${CONFIG.fps}`
  ].join(",");

  const audioFilter =
    `adelay=${Math.round(actualLeadInSec * 1000)}:all=1,apad`;

  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-hide_banner",
      "-ss", videoStartSec.toFixed(3),
      "-i", rawVideoPath,
      "-i", AUDIO_PATH,
      "-map", "0:v:0",
      "-map", "1:a:0",
      "-vf", videoFilter,
      "-af", audioFilter,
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

function isIgnorableRequest(url) {
  return url.endsWith("/favicon.ico") || url.startsWith("data:");
}

async function main() {
  requireFile(AVATAR_PATH);
  requireFile(AUDIO_PATH);
  validateGlb(AVATAR_PATH);

  for (const dir of [TEMP_VIDEO_DIR, DEBUG_DIR]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }

  const { server, url: serverUrl } = await startServer();
  const pageUrl = `${serverUrl}/public/index.html`;

  console.log(`الخادم المحلي: ${serverUrl}`);

  let browser = null;
  let context = null;
  let page = null;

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
      deviceScaleFactor: 1,
      recordVideo: {
        dir: TEMP_VIDEO_DIR,
        size: {
          width: CONFIG.renderWidth,
          height: CONFIG.renderHeight
        }
      }
    });

    /* بداية تسجيل الفيديو تقريبًا = لحظة إنشاء الصفحة */
    const recordingStartedAt = Date.now();
    page = await context.newPage();

    page.on("console", (message) => {
      console.log(`[Browser ${message.type()}] ${message.text()}`);
    });

    page.on("pageerror", (error) => {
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

    console.log("تم تحميل المجسم. بدء الصوت...");

    const { duration, startedAt } = await page.evaluate(() =>
      window.startAudio()
    );

    if (!Number.isFinite(duration) || duration <= 0) {
      throw new Error(`مدة الصوت غير صالحة: ${String(duration)}`);
    }

    const audioOffsetSec =
      (startedAt - recordingStartedAt + CONFIG.syncAdjustMs) / 1000;

    console.log(
      `بدأ الصوت بعد ${audioOffsetSec.toFixed(2)} ثانية من بدء التسجيل. ` +
      `مدة الصوت: ${duration.toFixed(2)} ثانية`
    );

    /*
     * ننتظر داخل Node.js لا داخل المتصفح (لا نعتمد على onended)،
     * مع هامش صغير إضافي حتى لا يُقطع آخر المقطع.
     */
    await new Promise((resolve) => {
      setTimeout(resolve, Math.ceil(duration * 1000) + CONFIG.tailMs + 400);
    });

    console.log("انتهى الصوت. حفظ التسجيل...");

    const recordedVideo = page.video();

    await context.close();
    context = null;

    const rawVideoPath = await recordedVideo.path();

    /* نسخة للفحص عند وجود مشكلة في المزامنة */
    fs.copyFileSync(rawVideoPath, `${DEBUG_DIR}/raw.webm`);

    console.log("دمج الفيديو مع الصوت الأصلي...");

    muxVideo({
      rawVideoPath,
      audioOffsetSec,
      audioDurationSec: duration
    });

    fs.rmSync(TEMP_VIDEO_DIR, { recursive: true, force: true });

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
