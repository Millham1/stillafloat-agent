// newsletter-video.ts — NewsletterVideoChoice: which video leads this week's issue. Pure rules, no I/O.
//
// Why this exists (Mark, 2027-01-01: "my newsletter is running the same video selection repeatedly.
// the shokz video. this week should have ran the cuba video"). The newsletter used to lead with the
// video pinned by the dashboard's "Feature on Homepage" button, and a pin never expires: the Shokz
// video, pinned in October, led every English issue through 2027-01-01 while newer long videos came
// and went. His rulings the same day:
//   • the newsletter no longer reads the home page pin;
//   • "do not hold stories in queue. example next week the cuba story will be old news": nothing waits
//     its turn. With no answer from him the newest long video leads;
//   • "have the daily brief ask me which of the 4 latest videos to publish. list them and place n acce"
//     (his message stopped there; read as an Accept button beside each): the brief lists the four
//     latest long videos, and the one he accepts leads.
// My readings, each said to him: "videos" here are long videos, never Shorts; a video that already led
// an issue is not picked again unless he accepts it himself; when all four have led and he has not
// answered, the issue goes out with no video rather than a repeat.
//
// The I/O around these rules (the saved record, the brief question, the draft) is lib/newsletter-video-desk.ts.

import { inLanguage } from "./youtube-api";
import type { NotifyButton } from "./notify";

/** A video as the six-hourly YouTube scan stores it (platform_state "youtube-channel"). */
export interface ChannelVideo {
  id: string;
  title: string;
  thumbnail?: string;
  published?: string;
  isShort?: boolean;
  lang?: unknown;
  views?: number;
  titleEs?: string;
}

/** Mark's accepted video for one issue. `issue` is the Friday it goes out, YYYY-MM-DD. */
export interface VideoChoice { issue: string; videoId: string; at: string }
/** A video that led an issue that went out. */
export interface LedVideo { videoId: string; issue: string; at: string }
/** The record this component keeps (platform_state "newsletter-video"). */
export interface VideoRecord { choice?: VideoChoice; led?: LedVideo[] }

/** How many videos the brief offers him. */
export const OFFERED = 4;

const time = (v: ChannelVideo): number => new Date(v.published || 0).getTime() || 0;

/** The latest long English videos, newest first. Never a Short, never a video with no recorded language. */
export function latestLongVideos(videos: ChannelVideo[], n: number = OFFERED): ChannelVideo[] {
  return videos
    .filter((v) => v.id && !v.isShort && inLanguage(v, "en"))
    .sort((a, b) => time(b) - time(a))
    .slice(0, n);
}

/**
 * The video that leads the issue going out on `issue`.
 *   1. The one Mark accepted for this issue, when it is still on the channel.
 *   2. Else the newest of the offered videos that has not led an issue.
 *   3. Else none: the issue carries no video block.
 */
export function pickIssueVideo(input: {
  videos: ChannelVideo[];
  issue: string;
  choice?: VideoChoice | null;
  /** Ids of videos that already led an issue. */
  led: string[];
}): { video: ChannelVideo; why: "accepted" | "newest" } | null {
  const { videos, issue, choice, led } = input;
  if (choice && choice.issue === issue) {
    const accepted = videos.find((v) => v.id === choice.videoId);
    if (accepted) return { video: accepted, why: "accepted" };
  }
  const fresh = latestLongVideos(videos).find((v) => !led.includes(v.id));
  return fresh ? { video: fresh, why: "newest" } : null;
}

// ── The week ─────────────────────────────────────────────────────────────────
// The issue is drafted on Thursday and goes out on Friday (index.ts, the weekly marketing job). An
// issue is named by the Friday it goes out, on Mark's clock.

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function localDay(now: Date, tz: string): { ymd: string; weekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" }).formatToParts(now);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "";
  return { ymd: `${get("year")}-${get("month")}-${get("day")}`, weekday: WEEKDAYS.indexOf(get("weekday") as (typeof WEEKDAYS)[number]) };
}

function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The Friday (YYYY-MM-DD on Mark's clock) the next issue goes out; today when today is Friday. */
export function issueDate(now: Date, tz: string): string {
  const { ymd, weekday } = localDay(now, tz);
  return addDays(ymd, (5 - weekday + 7) % 7);
}

/**
 * Is the brief asking right now? From Wednesday morning (the day before the draft) until this week's
 * issue starts going out. Asking all week would leave a question on his list for six days; asking
 * only after the draft would leave him no time before Friday.
 */
export function askOpen(now: Date, tz: string, draft: { status?: string; generatedAt?: string } | null): boolean {
  const { weekday } = localDay(now, tz);
  if (weekday < 3 || weekday > 5) return false; // Wednesday, Thursday, Friday only
  return !issueLeft(now, tz, draft);
}

/** Has this week's issue already gone out (or started to)? */
export function issueLeft(now: Date, tz: string, draft: { status?: string; generatedAt?: string } | null): boolean {
  if (!draft?.generatedAt || (draft.status !== "sent" && draft.status !== "sending")) return false;
  const thursday = addDays(issueDate(now, tz), -1);
  return localDay(new Date(draft.generatedAt), tz).ymd >= thursday;
}

/** Is the saved draft this week's, still open to a change of video? */
export function draftOpenForIssue(now: Date, tz: string, draft: { status?: string; generatedAt?: string } | null): boolean {
  if (!draft?.generatedAt || draft.status !== "pending") return false;
  return localDay(new Date(draft.generatedAt), tz).ymd >= addDays(issueDate(now, tz), -1);
}

// ── The question on the brief ────────────────────────────────────────────────

export const VIDEO_QUESTION_TYPE = "newsletter_video";

function shortDate(iso: string | undefined, tz: string): string {
  if (!iso) return "";
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric" }).format(new Date(iso));
}

/**
 * The brief's question: the offered videos, each with its own Accept button. `fallback` is the video
 * that leads when he does not answer, so the question says what silence means.
 */
export function videoQuestion(input: {
  videos: ChannelVideo[];
  led: LedVideo[];
  issue: string;
  tz: string;
}): { title: string; body: string; buttons: NotifyButton[] } | null {
  const offered = latestLongVideos(input.videos);
  if (offered.length === 0) return null;
  const ledIds = input.led.map((l) => l.videoId);
  const fallback = pickIssueVideo({ videos: input.videos, issue: input.issue, led: ledIds });
  const friday = shortDate(`${input.issue}T12:00:00Z`, "UTC");
  const silence = fallback
    ? `With no answer, "${fallback.video.title}" leads (the newest one that has not led an issue).`
    : "With no answer the issue goes out with no video: all of these have already led an issue.";
  return {
    title: `Which video leads the newsletter going out Friday, ${friday}?`,
    body: `The ${offered.length === 1 ? "latest long video" : `${offered.length} latest long videos`}, newest first. Tap Accept beside the one to run. ${silence}`,
    buttons: offered.map((v) => {
      const ledOn = input.led.find((l) => l.videoId === v.id);
      const facts = [
        `out ${shortDate(v.published, input.tz)}`,
        `${(v.views ?? 0).toLocaleString("en-US")} ${v.views === 1 ? "view" : "views"}`,
        ...(ledOn ? [`led the ${shortDate(`${ledOn.issue}T12:00:00Z`, "UTC")} issue`] : []),
      ];
      return {
        label: "Accept",
        detail: `${v.title} (${facts.join(", ")})`,
        method: "POST",
        path: `/api/newsletter/video-choice?videoId=${encodeURIComponent(v.id)}`,
      };
    }),
  };
}
