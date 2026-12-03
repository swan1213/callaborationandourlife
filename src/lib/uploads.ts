import { createHmac, randomUUID } from "node:crypto";
import { v2 as cloudinary } from "cloudinary";
import { HttpError } from "./auth";

/**
 * Image uploads (screenshots, chat images, avatars) go straight from the browser to storage:
 * Cloudinary first, ImageKit as the fallback when Cloudinary is unavailable (disabled account,
 * quota reached, not configured). Stored images keep working from whichever service holds them.
 */

const ROOT = process.env.CLOUDINARY_ROOT_FOLDER || "tailorbid";
export const SCREENSHOT_FOLDER = `${ROOT}/screenshots`;
export const CHAT_FOLDER = `${ROOT}/chat`;

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/bmp": "bmp",
};

export type UploadSign =
  | { provider: "cloudinary"; cloudName: string; apiKey: string; timestamp: number; folder: string; signature: string }
  | { provider: "imagekit"; publicKey: string; token: string; expire: number; signature: string; folder: string; fileName: string };

// ---------- Cloudinary ----------

function cloudinaryConfig() {
  const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
  if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) return null;
  cloudinary.config({ cloud_name: CLOUDINARY_CLOUD_NAME, api_key: CLOUDINARY_API_KEY, api_secret: CLOUDINARY_API_SECRET, secure: true });
  return { cloudName: CLOUDINARY_CLOUD_NAME, apiKey: CLOUDINARY_API_KEY, apiSecret: CLOUDINARY_API_SECRET };
}

/** Cached Cloudinary health (per server instance): a failed ping or a failed browser upload marks it down for a while. */
const HEALTH_TTL_MS = 10 * 60 * 1000;
let health: { ok: boolean; at: number } | null = null;

export function markCloudinaryDown() {
  health = { ok: false, at: Date.now() };
}

async function cloudinaryUp() {
  if (!cloudinaryConfig()) return false;
  if (health && Date.now() - health.at < HEALTH_TTL_MS) return health.ok;
  let ok = true;
  try {
    await cloudinary.api.ping();
  } catch (e) {
    const err = e as { error?: { http_code?: number; message?: string } };
    // Only an answer from Cloudinary saying no (disabled account, bad credentials, limits) counts as down;
    // a network blip falls through to the browser upload, which falls back by itself if it fails.
    const code = err?.error?.http_code;
    ok = !(code && code >= 400 && code < 500);
    if (!ok) console.warn(`Cloudinary unavailable (${code} ${err.error?.message}); uploads go to ImageKit`);
  }
  health = { ok, at: Date.now() };
  return ok;
}

// ---------- ImageKit ----------

function imagekitConfig() {
  const { IMAGEKIT_PUBLIC_KEY, IMAGEKIT_PRIVATE_KEY, IMAGEKIT_URL_ENDPOINT } = process.env;
  if (!IMAGEKIT_PUBLIC_KEY || !IMAGEKIT_PRIVATE_KEY || !IMAGEKIT_URL_ENDPOINT) return null;
  return { publicKey: IMAGEKIT_PUBLIC_KEY, privateKey: IMAGEKIT_PRIVATE_KEY, urlEndpoint: IMAGEKIT_URL_ENDPOINT.replace(/\/+$/, "") };
}
const imagekitAuth = (privateKey: string) => `Basic ${Buffer.from(`${privateKey}:`).toString("base64")}`;

/** ImageKit file paths (our public ids) end in a file extension; Cloudinary public ids (random, no extension) never do. */
const isImageKitPath = (publicId: string) => /\.[a-z0-9]+$/i.test(publicId);

function signImageKit(folder: string, file: { size: number; type: string }): UploadSign {
  const ik = imagekitConfig()!;
  const ext = IMAGE_EXT[file.type];
  if (!ext) throw new HttpError(400, "Only PNG, JPEG, WebP, GIF, AVIF or BMP images can be uploaded");
  if (!Number.isInteger(file.size) || file.size <= 0 || file.size > MAX_UPLOAD_BYTES) throw new HttpError(400, "Images must be 10 MB or smaller");
  const token = randomUUID();
  const expire = Math.floor(Date.now() / 1000) + 10 * 60; // ImageKit allows at most 1 hour
  const signature = createHmac("sha1", ik.privateKey).update(token + expire).digest("hex");
  // The file name is chosen here (random, uploaded with useUniqueFileName=false), so its path is known for deletes.
  return { provider: "imagekit", publicKey: ik.publicKey, token, expire, signature, folder: `/${folder}`, fileName: `${randomUUID().replaceAll("-", "")}.${ext}` };
}

async function destroyImageKit(filePath: string) {
  const ik = imagekitConfig();
  if (!ik) return;
  const slash = filePath.lastIndexOf("/");
  const q = new URLSearchParams({ path: `/${filePath.slice(0, slash)}/`, searchQuery: `name = "${filePath.slice(slash + 1)}"`, limit: "1" });
  // ImageKit's search only sees a new file ~15 s after upload; an image removed sooner stays behind (harmless, unused).
  const found = await fetch(`https://api.imagekit.io/v1/files?${q}`, { headers: { Authorization: imagekitAuth(ik.privateKey) } });
  if (!found.ok) throw new Error(`ImageKit lookup ${found.status}`);
  const [hit] = (await found.json()) as { fileId: string }[];
  if (!hit) return;
  const res = await fetch(`https://api.imagekit.io/v1/files/${hit.fileId}`, { method: "DELETE", headers: { Authorization: imagekitAuth(ik.privateKey) } });
  if (!res.ok && res.status !== 404) throw new Error(`ImageKit delete ${res.status}`);
}

// ---------- shared ----------

/**
 * Signature for one browser → storage upload. Cloudinary when it's up; otherwise (or when the browser
 * reports that a Cloudinary upload just failed: skipCloudinary) ImageKit, if configured.
 */
export async function signUpload(folder: string, file: { size: number; type: string }, skipCloudinary = false): Promise<UploadSign> {
  if (skipCloudinary) markCloudinaryDown();
  const fallback = !!imagekitConfig();
  if (!skipCloudinary || !fallback) {
    const cfg = cloudinaryConfig();
    if (cfg && (!fallback || (await cloudinaryUp()))) {
      const timestamp = Math.round(Date.now() / 1000);
      const signature = cloudinary.utils.api_sign_request({ folder, timestamp }, cfg.apiSecret);
      return { provider: "cloudinary", cloudName: cfg.cloudName, apiKey: cfg.apiKey, timestamp, folder, signature };
    }
  }
  if (fallback) return signImageKit(folder, file);
  throw new HttpError(503, "Image storage is not available right now. Ask an admin to check the Cloudinary / ImageKit settings.");
}

export async function destroyAsset(publicId: string) {
  try {
    if (isImageKitPath(publicId)) await destroyImageKit(publicId);
    else if (cloudinaryConfig()) await cloudinary.uploader.destroy(publicId);
  } catch (e) {
    console.error("Image delete failed", publicId, e);
  }
}

/** A URL of an image stored by this app (Cloudinary or ImageKit). */
export function isOurUploadUrl(url: string) {
  const name = process.env.CLOUDINARY_CLOUD_NAME;
  if (name && url.startsWith(`https://res.cloudinary.com/${name}/`)) return true;
  const ik = process.env.IMAGEKIT_URL_ENDPOINT?.replace(/\/+$/, "");
  return !!ik && url.startsWith(`${ik}/`);
}
