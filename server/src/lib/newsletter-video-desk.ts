// newsletter-video-desk.ts — the I/O around NewsletterVideoChoice (lib/newsletter-video.ts holds the rules).
//
// Reads:   the channel's videos      platform_state "youtube-channel" (the six-hourly YouTube scan)
//          the saved English issue   passed in by the caller (lib/newsletter.ts owns the drafts)
// Keeps:   platform_state "newsletter-video" = { choice, led[] }
//            choice  the video Mark accepted on the brief, and the Friday it is for
//            led     every video that led an issue that went out
// Asks:    one "Waiting on you" item (public.actions, type newsletter_video, one per issue) that lists
//          the four latest long videos with an Accept button beside each
// Called by: the weekly draft (issueVideo), the send (recordVideoLed), the brief job (askWhichVideo),
//            POST /api/newsletter/video-choice (acceptIssueVideo)

import { readJson, writeJson, PATHS } from "./persistence";
import { createAction, retitleActionsForSource, resolveActionsForSource, actionExistsForSource } from "./actions";
import { logger } from "./logger";
import {
  latestLongVideos, pickIssueVideo, issueDate, askOpen, issueLeft, videoQuestion, VIDEO_QUESTION_TYPE,
  type ChannelVideo, type LedVideo, type VideoRecord,
} from "./newsletter-video";

const RECORD_KEY = "newsletter-video";
const LED_KEPT = 260; // five years of weekly issues
const tz = (): string => process.env["TIMEZONE"] || "America/New_York";

/** The part of a saved issue this component reads. */
export interface IssueView { status?: string; generatedAt?: string; video?: { id: string } }

export async function loadVideoRecord(): Promise<VideoRecord> {
  return readJson<VideoRecord>(RECORD_KEY, {});
}

async function channelVideos(): Promise<ChannelVideo[]> {
  const ch = await readJson<{ videos?: Array<Record<string, unknown>> }>(PATHS.youtubeChannel, {});
  return (ch.videos ?? []).map((v) => ({
    id: String(v["id"] ?? ""),
    title: String(v["title"] ?? ""),
    thumbnail: String(v["thumbnail"] ?? ""),
    published: typeof v["published"] === "string" ? (v["published"] as string) : undefined,
    isShort: v["isShort"] === true,
    lang: v["lang"],
    views: Number(v["views"]) || 0,
    ...(typeof v["titleEs"] === "string" ? { titleEs: v["titleEs"] as string } : {}),
  }));
}

/**
 * Every video that has led an issue: the record, plus the saved issue when it went out before this
 * record existed (the 2027-01-01 issue led with the Shokz video and is on no record).
 */
function ledVideos(record: VideoRecord, saved: IssueView | null): LedVideo[] {
  const led = [...(record.led ?? [])];
  const went = saved && (saved.status === "sent" || saved.status === "sending") && saved.video?.id && saved.generatedAt;
  if (went && !led.some((l) => l.videoId === saved.video!.id)) {
    led.push({ videoId: saved.video!.id, issue: issueDate(new Date(saved.generatedAt!), tz()), at: saved.generatedAt! });
  }
  return led;
}

/** The video for the issue being drafted now. `saved` is the English issue on file (last week's, on a Thursday). */
export async function issueVideo(saved: IssueView | null, now: Date = new Date()): Promise<{ id: string; title: string; thumbnail: string } | null> {
  const [record, videos] = await Promise.all([loadVideoRecord(), channelVideos()]);
  const issue = issueDate(now, tz());
  const picked = pickIssueVideo({ videos, issue, choice: record.choice, led: ledVideos(record, saved).map((l) => l.videoId) });
  logger.info({ issue, video: picked?.video.id ?? null, why: picked?.why ?? "none left" }, "newsletter: this issue's video");
  if (!picked) return null;
  const v = picked.video;
  return { id: v.id, title: v.title, thumbnail: v.thumbnail || `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg` };
}

/** Our Spanish title for a video, when YouTube carries one. */
export async function spanishTitleOf(videoId: string): Promise<string | null> {
  return (await channelVideos()).find((v) => v.id === videoId)?.titleEs ?? null;
}

/** The English issue is going out: its video has led an issue, and the question for it is over. */
export async function recordVideoLed(issueSent: IssueView, now: Date = new Date()): Promise<void> {
  const issue = issueSent.generatedAt ? issueDate(new Date(issueSent.generatedAt), tz()) : issueDate(now, tz());
  try {
    if (issueSent.video?.id) {
      const record = await loadVideoRecord();
      const led = (record.led ?? []).filter((l) => !(l.videoId === issueSent.video!.id && l.issue === issue));
      led.push({ videoId: issueSent.video.id, issue, at: now.toISOString() });
      await writeJson(RECORD_KEY, { ...record, led: led.slice(-LED_KEPT) });
    }
    await resolveActionsForSource(VIDEO_QUESTION_TYPE, issue, "dismissed");
  } catch (err) {
    // The send never waits on this record.
    logger.warn({ err, issue }, "newsletter: could not record the video that led this issue");
  }
}

export type AcceptResult =
  | { ok: true; issue: string; video: { id: string; title: string; thumbnail: string } }
  | { ok: false; status: 400 | 409; error: string };

/** Mark tapped Accept beside a video on the brief. */
export async function acceptIssueVideo(videoId: string, saved: IssueView | null, now: Date = new Date()): Promise<AcceptResult> {
  if (issueLeft(now, tz(), saved)) return { ok: false, status: 409, error: "This week's issue has already gone out. The question comes back on Wednesday for the next one." };
  const offered = latestLongVideos(await channelVideos());
  const v = offered.find((x) => x.id === videoId);
  if (!v) return { ok: false, status: 400, error: "That video is not one of the four latest long videos." };
  const issue = issueDate(now, tz());
  const record = await loadVideoRecord();
  await writeJson(RECORD_KEY, { ...record, choice: { issue, videoId: v.id, at: now.toISOString() } });
  await resolveActionsForSource(VIDEO_QUESTION_TYPE, issue, "done");
  logger.info({ issue, video: v.id }, "newsletter: Mark accepted this issue's video");
  return { ok: true, issue, video: { id: v.id, title: v.title, thumbnail: v.thumbnail || `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg` } };
}

/**
 * The brief job's step: put the question on Mark's list, or bring its four videos up to date.
 * One question per issue. Once he has answered or cleared it, it does not come back for that issue.
 */
export async function askWhichVideo(saved: IssueView | null, now: Date = new Date()): Promise<"asked" | "updated" | "answered" | "not now" | "no videos"> {
  const issue = issueDate(now, tz());
  if (!askOpen(now, tz(), saved)) return "not now";
  const record = await loadVideoRecord();
  if (record.choice?.issue === issue) return "answered";
  const q = videoQuestion({ videos: await channelVideos(), led: ledVideos(record, saved), issue, tz: tz() });
  if (!q) return "no videos";
  if ((await retitleActionsForSource(VIDEO_QUESTION_TYPE, issue, q)) > 0) return "updated";
  if (await actionExistsForSource(VIDEO_QUESTION_TYPE, issue)) return "answered"; // he cleared it: silence, so the newest leads
  await createAction({ type: VIDEO_QUESTION_TYPE, source_ref: issue, ...q });
  return "asked";
}
