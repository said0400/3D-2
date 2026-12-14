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
}

try {
  requireFile(AVATAR_PATH);
  requireFile(AUDIO_PATH);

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
    () => window.avatarReady === true,
    {
      timeout: 180000
    }
  );

  console.log("تم تحميل المجسم. بدء الصوت...");

  await page.evaluate(async () => {
    if (typeof window.startAudio !== "function") {
      throw new Error("الدالة window.startAudio غير متاحة");
    }

    await window.startAudio();
  });

  console.log("بدأ التسجيل. انتظار انتهاء الصوت...");

  await page.waitForFunction(
    () => window.videoFinished === true,
    {
      timeout: 600000
    }
  );

  console.log("انتهى الصوت. حفظ التسجيل...");

  const recordedVideo = page.video();

  /*
   * يجب إغلاق context حتى يكتمل ملف Playwright.
   */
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
