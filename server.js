import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));

/* فقط هذان المجلدان متاحان عبر الخادم (لا package.json ولا .git ...) */
const PUBLIC_DIRS = new Set(["public", "assets"]);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".mp3": "audio/mpeg",
  ".bin": "application/octet-stream",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon"
};

function send(res, status, message) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(message);
}

/**
 * يشغّل خادم ملفات ثابتة محلي.
 * port = 0 يعني اختيار منفذ حر تلقائيًا (لا تعارض مع أي خدمة أخرى).
 */
export function startServer({ port = 0, host = "127.0.0.1" } = {}) {
  const server = http.createServer((req, res) => {
    try {
      const { pathname } = new URL(req.url, "http://localhost");
      const relative = decodeURIComponent(pathname);

      if (relative === "/") {
        res.writeHead(302, { Location: "/public/index.html" });
        res.end();
        return;
      }

      const filePath = path.resolve(ROOT, "." + relative);
      const topLevel = path.relative(ROOT, filePath).split(path.sep)[0];

      if (!filePath.startsWith(ROOT + path.sep) || !PUBLIC_DIRS.has(topLevel)) {
        send(res, 404, "Not found");
        return;
      }

      const stat = fs.statSync(filePath, { throwIfNoEntry: false });

      if (!stat || !stat.isFile()) {
        send(res, 404, "Not found");
        return;
      }

      res.writeHead(200, {
        "Content-Type":
          MIME_TYPES[path.extname(filePath).toLowerCase()] ||
          "application/octet-stream",
        "Content-Length": stat.size,
        "Cache-Control": "no-store"
      });

      if (req.method === "HEAD") {
        res.end();
        return;
      }

      fs.createReadStream(filePath)
        .on("error", () => res.destroy())
        .pipe(res);
    } catch (error) {
      send(res, 400, "Bad request");
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const actualPort = server.address().port;
      resolve({ server, url: `http://${host}:${actualPort}` });
    });
  });
}

/* تشغيل مباشر للمعاينة: npm start */
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { url } = await startServer({ port: 4173 });
  console.log(`Preview: ${url}/public/index.html?debug`);
}
