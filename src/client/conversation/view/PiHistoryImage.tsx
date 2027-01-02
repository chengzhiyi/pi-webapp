import { useEffect, useRef, useState } from "react";
import { ImageLightbox } from "./ImageLightbox.tsx";
import css from "./MessageImage.module.css";
import { localize as t } from "#ui/locale/preference.ts";

const IMAGE_LOAD_TIMEOUT_MS = 15_000;

// Bound the image long edge without upscaling.
function singleFit(width: number, height: number) {
  const natural = width / height;
  const ratio = Math.min(4, Math.max(0.25, natural));
  const box = ratio >= 1 ? { width: 240, height: 240 / ratio } : { width: 240 * ratio, height: 240 };
  const scale = Math.min(1, width / box.width, height / box.height);
  return {
    width: Math.max(1, Math.round(box.width * scale)),
    height: Math.max(1, Math.round(box.height * scale)),
    objectPosition: natural < 0.25 ? "center top" : natural > 4 ? "left center" : "center",
  };
}

export function PiHistoryImage({ name, messageId, index, file, tile, loadImage }: {
  name: string;
  messageId: string;
  index: number;
  file?: File;
  tile: boolean;
  loadImage: (messageId: string, index: number, signal: AbortSignal) => Promise<Blob>;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const loader = useRef(loadImage);
  loader.current = loadImage;

  // biome-ignore lint/correctness/useExhaustiveDependencies: The retry button advances the attempt to reload the same image.
  useEffect(() => {
    setUrl(null);
    setFailed(false);
    setSize(null);
    setOpen(false);
    if (file) {
      const previewUrl = URL.createObjectURL(file);
      setUrl(previewUrl);
      return () => URL.revokeObjectURL(previewUrl);
    }

    const controller = new AbortController();
    let objectUrl: string | null = null;
    const deadline = setTimeout(() => {
      controller.abort();
      setFailed(true);
    }, IMAGE_LOAD_TIMEOUT_MS);
    void loader.current(messageId, index, controller.signal).then((blob) => {
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    }).finally(() => clearTimeout(deadline));
    return () => {
      clearTimeout(deadline);
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [file, messageId, index, attempt]);

  const fit = !tile && size ? singleFit(size.width, size.height) : null;
  if (failed) return <button type="button" className={css.error} data-variant={tile ? "tile" : "single"} onClick={() => setAttempt((value) => value + 1)}>{t("图片加载失败，重试", "Image failed to load. Retry")}</button>;
  return <>
    <button type="button" className={css.frame} data-variant={tile ? "tile" : "single"} aria-label={t(`预览 ${name}`, `Preview ${name}`)} title={t("查看原图", "View original image")} disabled={!url} onClick={() => setOpen(true)} style={fit ? { width: fit.width, height: fit.height } : undefined}>
      {url ? <img src={url} alt={name} onLoad={(event) => setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} onError={() => setFailed(true)} style={fit ? { objectPosition: fit.objectPosition } : undefined} /> : <span className={css.loading}>{t("加载中", "Loading")}</span>}
    </button>
    {open && url && <ImageLightbox src={url} alt={name} labels={{ dialog: t("图片预览", "Image preview"), close: t("关闭预览", "Close preview") }} onClose={() => setOpen(false)} />}
  </>;
}
