"use client";

import { api } from "@/components/ui";
import type { UploadSign } from "./uploads";

export type UploadedImage = { url: string; publicId: string; width?: number; height?: number };

/**
 * Uploads one image straight from the browser: to Cloudinary, or to ImageKit when Cloudinary is
 * unavailable. If a Cloudinary upload fails (disabled account, quota reached, network), it is retried on ImageKit.
 */
export async function uploadImage(file: File, kind?: "chat"): Promise<UploadedImage> {
  const sign = (skipCloudinary: boolean) =>
    api<UploadSign>("/api/uploads/sign", { method: "POST", json: { kind, size: file.size, type: file.type, skipCloudinary } });

  let s = await sign(false);
  if (s.provider === "cloudinary") {
    try {
      return await toCloudinary(s, file);
    } catch (e) {
      const retry = await sign(true).catch(() => null);
      if (!retry || retry.provider !== "imagekit") throw e; // no fallback configured: show Cloudinary's error
      s = retry;
    }
  }
  return toImageKit(s, file);
}

async function toCloudinary(s: Extract<UploadSign, { provider: "cloudinary" }>, file: File): Promise<UploadedImage> {
  const fd = new FormData();
  fd.append("file", file);
  fd.append("api_key", s.apiKey);
  fd.append("timestamp", String(s.timestamp));
  fd.append("folder", s.folder);
  fd.append("signature", s.signature);
  const res = await fetch(`https://api.cloudinary.com/v1_1/${s.cloudName}/image/upload`, { method: "POST", body: fd });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || "Upload failed");
  return { url: data.secure_url, publicId: data.public_id, width: data.width, height: data.height };
}

async function toImageKit(s: Extract<UploadSign, { provider: "imagekit" }>, file: File): Promise<UploadedImage> {
  const fd = new FormData();
  fd.append("file", file);
  fd.append("fileName", s.fileName);
  fd.append("folder", s.folder);
  fd.append("useUniqueFileName", "false");
  fd.append("publicKey", s.publicKey);
  fd.append("signature", s.signature);
  fd.append("expire", String(s.expire));
  fd.append("token", s.token);
  const res = await fetch("https://upload.imagekit.io/api/v1/files/upload", { method: "POST", body: fd });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `Upload failed (${res.status})`);
  // filePath is "/<folder>/<fileName>"; without the leading slash it's the id the server checks and deletes by.
  return { url: data.url, publicId: String(data.filePath).replace(/^\/+/, ""), width: data.width, height: data.height };
}
