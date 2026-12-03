import { NextResponse } from "next/server";
import { handler, requireUser } from "@/lib/auth";
import { CHAT_FOLDER, signUpload, SCREENSHOT_FOLDER } from "@/lib/uploads";

/**
 * POST { kind?: "chat", size, type, skipCloudinary? } — signature for one browser → storage upload
 * (Cloudinary, or ImageKit when Cloudinary is unavailable): submission screenshots, chat images, avatars.
 */
export const POST = handler(async (req: Request) => {
  const user = await requireUser();
  const b = await req.json().catch(() => ({}));
  const folder = `${b?.kind === "chat" ? CHAT_FOLDER : SCREENSHOT_FOLDER}/${user._id}`;
  return NextResponse.json(await signUpload(folder, { size: Number(b?.size), type: String(b?.type ?? "") }, b?.skipCloudinary === true));
});
