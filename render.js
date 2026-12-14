import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const SERVER_URL = "http://127.0.0.1:4173";
const PAGE_URL = `${SERVER_URL}/public/index.html`;

const AVATAR_PATH = "./assets/avatar.glb";
const AUDIO_PATH = "./assets/audio.mp3";
const TEMP_VIDEO_DIR = "./temp_video";
const OUTPUT_PATH = "./output.mp4";

const VIDEO_WIDTH = 1080;
const VIDEO_HEIGHT = 1920;

let browser = null;
let context = null;

function requireFile(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`الملف غير موجود: ${filePath}`);
  }

  if (fs.statSync(filePath).size === 0) {
    throw new Error(`الملف فارغ: ${filePath}`);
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
    `Valid GLB: version=${version}, ` +
    `declared=${declaredLength}, actual=${actualLength}`
  );
}

try {
  requireFile(AVATAR_PATH);
  requireFile(AUDIO_PATH);
  validateGlb(AVATAR_PATH);

  fs.rmSync(TEMP_VIDEO_DIR, {
    recursive: true,
    force: true
  });

  fs.mkdirSync(TEMP_VIDEO_DIR, {
    recursive: true
  });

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
      width: VIDEO_WIDTH,
      height: VIDEO_HEIGHT
    },
    recordVideo: {
      dir: TEMP_VIDEO_DIR,
      size: {
        width: VIDEO_WIDTH,
        height: VIDEO_HEIGHT
      }
    }
  });

  const page = await context.newPage();

  page.on("console", (message) => {
    console.log(`[Browser ${message.type()}] ${message.text()}`);
  });

  page.on("pageerror", (error) => {
    console.error("[Browser error]", error);
  });

  console.log("فتح صفحة الشخصية...");

  await page.goto(PAGE_URL, {
    waitUntil: "domcontentloaded",
    timeout: 120000
  });

  console.log("انتظار تحميل المجسم...");

  await page.waitForFunction(
    () => window.avatarReady === true || window.avatarError !== null,
    {
      timeout: 180000
    }
  );

  const avatarError = await page.evaluate(() => window.avatarError);

  if (avatarError) {
    throw new Error(`فشل تحميل الشخصية: ${avatarError}`);
  }

  console.log("تم تحميل المجسم. بدء الصوت...");

  const audioDuration = await page.evaluate(async () => {
    if (typeof window.startAudio !== "function") {
      throw new Error("الدالة window.startAudio غير متاحة");
    }

    return await window.startAudio();
  });

  if (
    typeof audioDuration !== "number" ||
    !Number.isFinite(audioDuration) ||
    audioDuration <= 0
  ) {
    throw new Error(
      `مدة الصوت غير صالحة: ${String(audioDuration)}`
    );
  }

  console.log(`بدأ التسجيل. مدة الصوت: ${audioDuration.toFixed(2)} ثانية`);

  /*
   * لا نعتمد على onended أو waitForFunction.
   * ننتظر مدة الصوت مباشرة داخل Node.js.
   */
  const waitMilliseconds = Math.ceil(audioDuration * 1000) + 1800;

  await new Promise((resolve) => {
    setTimeout(resolve, waitMilliseconds);
  });

  console.log("انتهت مدة الصوت. حفظ التسجيل...");

  const recordedVideo = page.video();

  await context.close();
  context = null;

  const rawVideoPath = await recordedVideo.path();

  await browser.close();
  browser = null;

  console.log("دمج الفيديو مع الصوت الأصلي...");

  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-i",
      rawVideoPath,
      "-i",
      AUDIO_PATH,
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-shortest",
      OUTPUT_PATH
    ],
    {
      stdio: "inherit"
    }
  );

  fs.rmSync(TEMP_VIDEO_DIR, {
    recursive: true,
    force: true
  });

  console.log(`تم إنشاء الفيديو بنجاح: ${OUTPUT_PATH}`);
} catch (error) {
  console.error("فشل إنشاء الفيديو:");
  console.error(error);

  if (context) {
    await context.close().catch(() => {});
  }

  if (browser) {
    await browser.close().catch(() => {});
  }

  process.exitCode = 1;
}
