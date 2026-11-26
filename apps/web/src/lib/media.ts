/** Media helpers shared by chat badges, the editor drawer and the preview modal. */

export type MediaKind = "image" | "video" | "audio";

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;
const VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov|ogv|mkv)$/i;
const AUDIO_EXT_RE = /\.(mp3|m4a|wav|ogg|oga|flac|aac)$/i;

/** Strip URL query/hash + directory prefix so "a/b/shot.png?v=1" matches "shot.png". */
export function mediaBaseName(ref: string): string {
  const clean = ref.split("#")[0]!.split("?")[0]!;
  return clean.split(/[\\/]/).pop() ?? "";
}

export function mediaKindFromName(nameOrPath: string): MediaKind | null {
  const base = mediaBaseName(nameOrPath);
  if (!base) return null;
  if (IMAGE_EXT_RE.test(base)) return "image";
  if (VIDEO_EXT_RE.test(base)) return "video";
  if (AUDIO_EXT_RE.test(base)) return "audio";
  return null;
}

export function mediaKindFromMime(mime: string | undefined): MediaKind | null {
  if (!mime) return null;
  const m = mime.toLowerCase();
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("video/")) return "video";
  if (m.startsWith("audio/")) return "audio";
  return null;
}
