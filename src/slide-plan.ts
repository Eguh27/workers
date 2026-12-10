/* =========================================================
   RENCANA SLIDE — row menfess → daftar state render.
   Murni: tidak menyentuh DB, IG, atau Cloudinary, sehingga bisa
   dites tanpa kredensial. Dipakai worker render & publish.
======================================================== */
import { composeFess, MAX_DECORS } from './templates';
import type { RenderState } from './templates/render';

export interface SlideRow {
  submission_code: string;
  content: string;
  template: string;
  bg_preset: string | null;
  custom_config: Record<string, unknown> | null;
}

export type SlideItem =
  | { type: 'text'; text: string }
  | { type: 'pinterest'; url: string; imageUrl: string; label: string };

function textSlidesOf(row: SlideRow): string[] {
  const raw = row.custom_config?.slides;
  if (!Array.isArray(raw)) return [];
  return raw.filter((s): s is string => typeof s === 'string' && s.trim() !== '');
}

function isPinimg(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && /(^|\.)pinimg\.com$/i.test(u.hostname) && /\.(png|jpe?g|webp|gif)(\?|$)/i.test(u.pathname);
  } catch {
    return false;
  }
}

function normalizeLabel(label: unknown): string {
  return typeof label === 'string' ? label.trim().slice(0, 60) : '';
}

function slideItemsOf(row: SlideRow): SlideItem[] | null {
  const raw = row.custom_config?.slide_items;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const items: SlideItem[] = [];
  for (const it of raw) {
    if (!it || typeof it !== 'object') continue;
    const o = it as Record<string, unknown>;
    if (o.type === 'text' && typeof o.text === 'string' && o.text.trim()) {
      items.push({ type: 'text', text: o.text.trim() });
    } else if (o.type === 'pinterest' && typeof o.imageUrl === 'string' && isPinimg(o.imageUrl)) {
      const label = normalizeLabel(o.label) || 'Pinterest';
      const url = typeof o.url === 'string' ? o.url : '';
      items.push({ type: 'pinterest', url, imageUrl: o.imageUrl, label });
    }
  }
  return items.length > 0 ? items : null;
}

/** jumlah slide nyata — dari slide_items (baru) lalu slides (lama) */
export function slideCountOf(row: SlideRow): number {
  const items = slideItemsOf(row);
  if (items) return items.length;
  const texts = textSlidesOf(row);
  return texts.length > 1 ? texts.length : 1;
}

/** True bila `custom_config.slide_items` mengandung minimal 1 gambar Pinterest valid. */
export function hasPinterestImageSlide(customConfig: unknown): boolean {
  if (!customConfig || typeof customConfig !== 'object' || Array.isArray(customConfig)) return false;
  const raw = (customConfig as Record<string, unknown>).slide_items;
  if (!Array.isArray(raw) || raw.length === 0) return false;
  return raw.some((it) => {
    if (!it || typeof it !== 'object') return false;
    const o = it as Record<string, unknown>;
    return o.type === 'pinterest' && typeof o.imageUrl === 'string' && isPinimg(o.imageUrl);
  });
}

/** Status tujuan setelah render berhasil: kiriman gambar Pinterest ditahan untuk review manual. */
export function postRenderStatusFor(row: {
  custom_config: Record<string, unknown> | null;
}): 'rendered' | 'pending_image_review' {
  return hasPinterestImageSlide(row.custom_config) ? 'pending_image_review' : 'rendered';
}

/** URL semua slide untuk publish: pakai `custom_config.image_urls` bila ada,
 *  selain itu `image_url` tunggal. Slide yang hilang = error jelas, bukan
 *  carousel setengah jadi yang baru terlihat setelah publish. */
export function slideUrlsOf(row: { image_url: string | null; custom_config: Record<string, unknown> | null }): string[] {
  const stored = row.custom_config?.image_urls;
  const urls = Array.isArray(stored)
    ? stored.filter((u): u is string => typeof u === 'string' && u.trim() !== '')
    : [];
  if (urls.length > 0) return urls;
  if (row.image_url) return [row.image_url];
  throw new Error('image_url kosong — row belum dirender');
}

export function buildSlideStates(row: SlideRow): RenderState[] {
  const cfg = row.custom_config ?? {};
  const decors = ((cfg.decors as string[] | undefined) ?? []).slice(0, MAX_DECORS);
  const from = typeof cfg.from === 'string' ? cfg.from : '';
  const to = typeof cfg.to === 'string' ? cfg.to : '';
  const items = slideItemsOf(row);
  const texts = textSlidesOf(row);
  const effective: SlideItem[] = items ?? (texts.length > 1 ? texts.map((t) => ({ type: 'text' as const, text: t })) : [{ type: 'text' as const, text: row.content }]);
  const multi = effective.length > 1;

  return effective.map((item, i) => {
    const slide = multi ? { index: i + 1, total: effective.length } : undefined;
    if (item.type === 'pinterest') {
      return {
        template: row.template as RenderState['template'],
        content: '',
        code: row.submission_code,
        decors: decors as RenderState['decors'],
        bg: row.bg_preset,
        ...(slide ? { slide } : {}),
        pinterest: { imageSrc: item.imageUrl, label: item.label },
      };
    }
    return {
      template: row.template as RenderState['template'],
      content: composeFess(item.text, from, to),
      code: row.submission_code,
      decors: decors as RenderState['decors'],
      bg: row.bg_preset,
      ...(slide ? { slide } : {}),
    };
  });
}
