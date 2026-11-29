import { captionIssues } from '../creative/caption-quality';
import sharp from 'sharp';
import type { LayerManifest } from '../render/compose';
import type { Lang } from '../render/fonts';
import { proofSummary } from '../creative/ai-proofread';
import { checkContrast, checkLanguage, checkLayout, checkLogoPixels, findClaims, findWrongPhones, lintText, type QcCheck } from './checks';
import type { DupFinding } from '../dedup';
import type { VideoProbe } from '../video/probe';
import { FORMAT_SIZE } from '../render/templates';
import { normalizeText } from '../dedup/text';
import { COPY_DISTANCE } from '../creative/inspiration';
import type { MediaFormat } from '@prisma/client';

export interface QcInput {
  lang: Lang; format: MediaFormat;
  headline: string; badge?: string | null; supportingCopy?: string | null; cta: string; caption: string;
  manifest: LayerManifest; background: Buffer; finalImage: Buffer; logoPng: Buffer;
  usedLogoSha: string; approvedLogoSha: string;
  approvedPhones: { key: string; phone: string }[];
  /** numbers that may appear in the text but are not required on the design (the delivery line) */
  allowedExtraPhones?: string[];
  /** the reference (Freepik) nearest to the AI scene, by perceptual hash — a near copy blocks approval */
  inspirationNearest?: { id: string; distance: number } | null;
  productAllowed: boolean; duplicates: DupFinding[]; dryRun: boolean;
  video?: VideoProbe | null; videoError?: string | null;
  /** Full-AI posters: text drawn by the image model + (optional) vision transcription of it. */
  aiText?: { expected: string[]; transcript: string | null } | null;
  /** Admin setting: AI-drawn text needs a human approval (default true). */
  aiTextNeedsHuman?: boolean;
  /** vision layout inspection of a full-AI poster (product cut off, objects under the CTA zone…) */
  aiLayoutIssues?: string[];
  /** voice-over listen-back: share of the script's words understood (0–1) + words not heard */
  voicePronunciation?: { accuracy: number | null; missed?: string[] } | null;
  hashtags?: string[];
  /** Carousel: total images (cover included) and rendering problems. */
  carousel?: { images: number; problems: string[] } | null;
  /** «مؤشر الخوارزمية» after the automatic fixes (pipeline algorithm gate) */
  algorithm?: { score: number; grade: string; remaining: string[] } | null;
  /** the AI picture quality gate (layered scenes + reel shots) */
  imageQuality?: { score: number; pass: boolean; issues: string[]; retried: number } | null;
  /** V10 rubric on the finished ad: below the threshold → a human approves it (never auto-published) */
  adScore?: { total: number; threshold: number; weakness: string; versions: number; blocked?: string } | null;
  /** AI proofreading result (only when `useAiReview` is on) */
  aiProofread?: { applied: { wrong: string; fix: string; reason: string }[]; flagged: { wrong: string; fix: string; reason: string }[]; error?: string } | null;
  /** Gemini Veo requested for this reel: whether it was really used (otherwise FFmpeg fallback). */
  aiVideo?: { used: boolean; model: string | null; note: string | null } | null;
}

export interface QcReport { passed: boolean; publishable: boolean; checks: QcCheck[]; checkedAt: string; requiresHuman?: boolean }

export async function runQualityChecks(q: QcInput): Promise<QcReport> {
  const checks: QcCheck[] = [];
  const logoLayer = q.manifest.layers.find((l) => l.id === 'logo');

  checks.push({ id: 'logo_present', label: 'الشعار الرسمي موجود في التصميم', passed: !!logoLayer, severity: 'BLOCKER' });
  checks.push({ id: 'logo_fingerprint', label: 'بصمة الشعار تطابق الأصل المعتمد', passed: q.usedLogoSha === q.approvedLogoSha, severity: 'BLOCKER', detail: q.usedLogoSha.slice(0, 16) });
  if (logoLayer) checks.push(await checkLogoPixels(q.finalImage, q.background, q.logoPng, logoLayer.rect));

  const phoneLayers = q.manifest.layers.filter((l) => l.id.startsWith('contact:') && l.id.endsWith(':phone'));
  const missingPhones = q.approvedPhones.filter((p) => !phoneLayers.some((l) => l.id === `contact:${p.key}:phone` && l.text === p.phone && l.fits));
  checks.push({ id: 'phones', label: 'أرقام الهواتف الصحيحة (سار وسلماباد) موجودة', passed: q.approvedPhones.length > 0 && missingPhones.length === 0, severity: 'BLOCKER', detail: missingPhones.map((p) => `${p.key}: ${p.phone}`).join(', ') || undefined });

  const allCopy = [q.headline, q.badge ?? '', q.supportingCopy ?? '', q.cta, q.caption];
  const wrong = allCopy.flatMap((t) => findWrongPhones(t, [...q.approvedPhones.map((p) => p.phone), ...(q.allowedExtraPhones ?? [])]));
  if (q.inspirationNearest) {
    checks.push({ id: 'inspiration_original', label: 'التصميم أصلي وليس نسخة من مراجع الإلهام', passed: q.inspirationNearest.distance > COPY_DISTANCE, severity: 'BLOCKER', detail: `أقرب مرجع ${q.inspirationNearest.id}: فرق ${q.inspirationNearest.distance}/64` });
  }
  checks.push({ id: 'no_wrong_numbers', label: 'لا توجد أرقام هواتف غير معتمدة في النص', passed: wrong.length === 0, severity: 'BLOCKER', detail: wrong.join(', ') || undefined });

  checks.push(checkLanguage([q.headline, q.badge ?? '', q.supportingCopy ?? '', q.cta], q.lang));
  const lint = [q.headline, q.badge ?? '', q.supportingCopy ?? '', q.cta].filter(Boolean).flatMap((t) => lintText(t, q.lang).map((i) => `${i}: «${t}»`));
  checks.push({ id: 'proofread', label: 'تدقيق آلي للنص (أخطاء شكلية)', passed: lint.length === 0, severity: 'BLOCKER', detail: lint.join('; ') || undefined });
  const claims = allCopy.flatMap(findClaims);
  checks.push({ id: 'claims', label: 'لا توجد أسعار أو عروض أو ادعاءات غير موثقة', passed: claims.length === 0, severity: 'BLOCKER', detail: claims.join('; ') || undefined });

  checks.push(...checkLayout(q.manifest));
  checks.push(await checkContrast(q.background, q.manifest));

  checks.push({ id: 'product_allowed', label: 'المنتج مسموح لهذا الحساب', passed: q.productAllowed, severity: 'BLOCKER' });

  const meta = await sharp(q.finalImage).metadata();
  const want = FORMAT_SIZE[q.format];
  checks.push({ id: 'image_dimensions', label: `أبعاد الصورة ${want.w}×${want.h}`, passed: meta.width === want.w && meta.height === want.h, severity: 'BLOCKER', detail: `${meta.width}×${meta.height}` });
  checks.push({ id: 'image_format', label: 'صيغة الصورة مدعومة (JPEG)', passed: meta.format === 'jpeg', severity: 'BLOCKER', detail: meta.format });

  if (q.format === 'REEL_VIDEO') {
    const v = q.video;
    const ok = !!v && v.valid;
    checks.push({ id: 'video_valid', label: 'فيديو MP4 صالح (H.264، 1080×1920، المدة المطلوبة)', passed: ok, severity: 'BLOCKER', detail: q.videoError ?? v?.problems.join('; ') ?? 'لم يُنتج فيديو' });
  }

  checks.push({ id: 'duplicates', label: 'ليس تكرارًا محظورًا خلال فترة المنع', passed: q.duplicates.length === 0, severity: 'BLOCKER', detail: q.duplicates.map((d) => `${d.kind}/${d.scope}: ${d.detail}`).join('; ') || undefined });

  if (q.aiText) {
    const t = q.aiText.transcript;
    const { missing, garbled } = aiTextCheck(q.aiText.expected, t);
    checks.push({
      id: 'ai_text_review', label: 'مراجعة النص المرسوم بالذكاء الاصطناعي (قراءة آلية — تحتاج تأكيدك)', severity: 'WARNING',
      passed: !!t && missing.length === 0 && garbled === 0,
      detail: !t ? 'تعذرت القراءة الآلية — راجع النص بعينك قبل الاعتماد' : [missing.length ? `نص مطلوب لم يُقرأ مطابقًا: ${missing.join(' | ')}` : '', garbled ? `${garbled} كلمة غير واضحة` : ''].filter(Boolean).join('؛ ') || `قُرئ: ${t.replace(/\n/g, ' · ').slice(0, 200)}`,
    });
  }

  if (q.format === 'IMAGE_CAROUSEL') {
    const ok = !!q.carousel && q.carousel.images >= 5 && q.carousel.images <= 10 && q.carousel.problems.length === 0;
    checks.push({ id: 'carousel_slides', label: 'شرائح الكاروسيل مكتملة ومقروءة (5–10 صور، نص يتسع، أرقام الفرعين)', passed: ok, severity: 'BLOCKER', detail: !q.carousel ? 'لم تُنتج الشرائح' : [`${q.carousel.images} صور`, ...q.carousel.problems].join('؛ ') });
  }
  if (q.aiVideo) checks.push({ id: 'ai_video', label: 'فيديو ذكاء اصطناعي حقيقي (Gemini Veo)', passed: q.aiVideo.used, severity: 'WARNING', detail: q.aiVideo.used ? `Gemini ${q.aiVideo.model}` : `استُخدم FFmpeg بدلًا من Veo: ${q.aiVideo.note ?? ''}` });
  if (q.voicePronunciation && q.voicePronunciation.accuracy !== null) checks.push({ id: 'voice_pronunciation', label: 'وضوح نطق التعليق الصوتي (تحقق بالاستماع)', passed: q.voicePronunciation.accuracy >= 0.85, severity: 'WARNING', detail: `${Math.round(q.voicePronunciation.accuracy * 100)}% من الكلمات مفهومة${q.voicePronunciation.missed?.length ? ` — غير واضح: ${q.voicePronunciation.missed.join('، ')}` : ''}` });
  if (q.aiLayoutIssues) checks.push({ id: 'ai_layout', label: 'تخطيط الملصق: المنتج كامل والمنطقة السفلية خالية', passed: q.aiLayoutIssues.length === 0, severity: 'WARNING', detail: q.aiLayoutIssues.join('؛ ') || undefined });
  const capIssues = captionIssues(q.caption, { cta: q.cta, hashtags: q.hashtags });
  checks.push({ id: 'caption_quality', label: 'جودة نص المنشور (افتتاحية قصيرة، دعوة واضحة، ≤5 وسوم)', passed: capIssues.length === 0, severity: 'WARNING', detail: capIssues.join('؛ ') || undefined });

  if (q.adScore) checks.push({ id: 'ad_score', label: `مؤشر الخوارزمية الداخلي (معيار ${q.adScore.threshold}/100 — تقدير تحريري، ليس ضمانًا للانتشار)`, passed: q.adScore.total >= q.adScore.threshold && !q.adScore.blocked, severity: q.adScore.blocked ? 'BLOCKER' : 'WARNING', detail: `${q.adScore.total}/100${q.adScore.versions > 1 ? ` · أفضل ${q.adScore.versions} نسخ` : ''}${q.adScore.blocked ? ` — ${q.adScore.blocked}` : q.adScore.total < q.adScore.threshold && q.adScore.weakness ? ` — ${q.adScore.weakness}` : ''}` });
  if (q.imageQuality) checks.push({ id: 'image_quality', label: 'جودة الصورة: بلا نص داخلها، حادة، تعريض سليم', passed: q.imageQuality.pass, severity: 'WARNING', detail: `${q.imageQuality.score}/100${q.imageQuality.retried ? ` · أُعيد التوليد ${q.imageQuality.retried}×` : ''}${q.imageQuality.issues.length ? ` — ${q.imageQuality.issues.join('؛ ')}` : ''}` });
  if (q.aiProofread) checks.push({ id: 'ai_proofread', label: 'مراجعة لغوية بالذكاء الاصطناعي (الأخطاء المؤكدة صُحّحت قبل الرسم)', passed: !q.aiProofread.error && q.aiProofread.flagged.length === 0, severity: 'WARNING', detail: q.aiProofread.error ? `تعذّرت المراجعة: ${q.aiProofread.error}` : (proofSummary(q.aiProofread) || 'لا أخطاء') });
  if (q.algorithm) checks.push({ id: 'algorithm_index', label: 'مؤشر الخوارزمية B أو أعلى (≥ 70)', passed: q.algorithm.score >= 70, severity: 'WARNING', detail: `${q.algorithm.score}/100 (${q.algorithm.grade})${q.algorithm.remaining.length ? ` — ينقص: ${q.algorithm.remaining.join('؛ ')}` : ''}` });

  // Dry-run media is a preview only: it may pass design QC but can never be published.
  checks.push({ id: 'real_ai_media', label: 'المحتوى مولد فعليًا (ليس معاينة تجريبية)', passed: !q.dryRun, severity: 'BLOCKER', detail: q.dryRun ? 'وضع التجربة (Dry-run) — غير قابل للنشر' : undefined });

  const blockers = checks.filter((c) => c.severity === 'BLOCKER' && !c.passed);
  const designBlockers = blockers.filter((c) => c.id !== 'real_ai_media');
  return { passed: designBlockers.length === 0, publishable: blockers.length === 0, checks, checkedAt: new Date().toISOString(), requiresHuman: !!q.aiText && q.aiTextNeedsHuman !== false };
}

/**
 * V8 explicit QC verdict.
 *  PASS         — every blocker passed and nothing needs a human
 *  NEEDS_REVIEW — publishable, but a WARNING / AI-drawn text needs a human look
 *  NEEDS_ASSET  — blocked only because a required asset is missing or invalid (logo, media, real AI output)
 *  REJECTED     — content/brand/duplicate violation; regenerate instead of approving
 */
export type QcVerdict = 'PASS' | 'NEEDS_REVIEW' | 'NEEDS_ASSET' | 'REJECTED';
const ASSET_CHECKS = new Set(['logo_present', 'logo_fingerprint', 'image_dimensions', 'image_format', 'video_valid', 'real_ai_media']);
export function qcVerdict(r: QcReport | null | undefined): QcVerdict {
  if (!r) return 'NEEDS_ASSET';
  const failed = r.checks.filter((c) => c.severity === 'BLOCKER' && !c.passed);
  if (failed.length) return failed.every((c) => ASSET_CHECKS.has(c.id)) ? 'NEEDS_ASSET' : 'REJECTED';
  if (r.requiresHuman || r.checks.some((c) => c.severity === 'WARNING' && !c.passed)) return 'NEEDS_REVIEW';
  return 'PASS';
}
export const QC_VERDICT_AR: Record<QcVerdict, string> = { PASS: 'ناجح', NEEDS_REVIEW: 'يحتاج مراجعة', NEEDS_ASSET: 'ينقصه ملف/أصل', REJECTED: 'مرفوض' };

/** Does the text an image model drew match the verified copy? (machine reading; `[?]` marks illegible words) */
export function aiTextCheck(expected: string[], transcript: string | null | undefined, allowed: string[] = []): { ok: boolean; missing: string[]; garbled: number; foreign: string[] } {
  const norm = (x: string) => normalizeText(x).replace(/\s+/g, '');
  const t = transcript ?? '';
  const missing = t ? expected.filter((e) => e.trim() && !norm(t).includes(norm(e))) : expected.filter((e) => e.trim());
  const garbled = t ? (t.match(/\[\?\]/g)?.length ?? 0) : 0;
  // foreign text: a drawn line of ≥ 3 words whose words are mostly NOT in the approved copy (e.g. a slogan leaking from another ad)
  const vocab = new Set([...expected, ...allowed].flatMap((e) => normalizeText(e).split(/\s+/)).filter((w) => w.length > 1));
  const foreign = t ? t.split(/\n+/).map((l) => l.replace(/\[\?\]/g, '').trim()).filter((l) => {
    const ws = normalizeText(l).split(/\s+/).filter((w) => w.length > 1);
    return ws.length >= 3 && ws.filter((w) => !vocab.has(w)).length / ws.length > 0.6;
  }) : [];
  return { ok: !!t && missing.length === 0 && garbled === 0 && foreign.length === 0, missing, garbled, foreign };
}
