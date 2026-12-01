/**
 * User-agent classification without a third-party parser. Bots are detected
 * first and dropped by the collect handler; real traffic is bucketed into a
 * coarse device class. Deliberately small and heuristic — good enough for a
 * device breakdown, never a fingerprint.
 */

export type DeviceClass = "desktop" | "mobile" | "tablet" | "unknown";

/**
 * Case-insensitive substrings (regex fragments) that mark a non-human client.
 * Grouped by kind so additions stay reviewable. A beacon only arrives from a
 * client that ran the snippet or scripted the POST itself, so rendering
 * crawlers, AI agents that browse on a user's behalf, test runners and HTTP
 * libraries matter most; preview fetchers are listed for completeness.
 *
 * `bot` is guarded by a lookbehind because Cubot, an Android phone brand,
 * puts "CUBOT" in its user agent. In-app browsers that name their app (for
 * example "[Pinterest/Android]" or "Telegram-Android/10") are real people and
 * must not match; those services' crawlers all carry "bot" in their UA.
 */
const BOT_TOKENS = [
  // Generic crawler words.
  "(?<!cu)bot",
  "crawl",
  "spider",
  "slurp",
  "archiver",
  // Search, ads and AI fetchers whose UA does not say "bot".
  "mediapartners",
  "feedfetcher",
  "bingpreview",
  "google-inspectiontool",
  "googleother",
  "google-read-aloud",
  "chatgpt-user",
  "perplexity-user",
  "claude-user",
  "anthropic-ai",
  "meta-externalagent",
  "meta-externalfetcher",
  // Link preview fetchers.
  "facebookexternalhit",
  "embedly",
  "iframely",
  "quora link preview",
  "whatsapp",
  "discord",
  "skypeuripreview",
  // SEO tools.
  "semrush",
  "ahrefs",
  "mj12",
  "screaming frog",
  "siteimprove",
  // Headless and automated browsers, prerender services, test runners.
  "headless",
  "phantomjs",
  "puppeteer",
  "playwright",
  "selenium",
  "cypress",
  "jsdom",
  "prerender",
  // Performance and uptime monitors.
  "lighthouse",
  "gtmetrix",
  "pingdom",
  "uptimerobot",
  "uptime-kuma",
  "statuscake",
  "site24x7",
  "checkly",
  "datadog",
  "ptst\\/",
  // HTTP libraries and CLI clients.
  "python-requests",
  "python-urllib",
  "aiohttp",
  "httpx",
  "scrapy",
  "curl\\/",
  "wget\\/",
  "httpie",
  "axios\\/",
  "node-fetch",
  "undici",
  "go-http-client",
  "okhttp",
  "libwww",
  "java\\/",
  "http-client",
  "postmanruntime",
  "insomnia",
  "zgrab",
  "masscan",
];

const BOT_PATTERN = new RegExp(BOT_TOKENS.join("|"), "i");

const TABLET_PATTERN =
  /ipad|playbook|silk|kindle|(android(?!.*mobile))|tablet/i;

const MOBILE_PATTERN =
  /mobile|iphone|ipod|android.*mobile|windows phone|blackberry|bb10|opera mini|iemobile|webos/i;

const DESKTOP_PATTERN = /windows nt|macintosh|mac os x|cros|x11|linux/i;

/** True for common crawlers, monitors, preview fetchers, and HTTP libraries. */
export function isBot(userAgent: string): boolean {
  if (!userAgent) return true;
  return BOT_PATTERN.test(userAgent);
}

/** Classify a (non-bot) user agent into a coarse device class. */
export function classifyDevice(userAgent: string): DeviceClass {
  if (!userAgent) return "unknown";
  if (TABLET_PATTERN.test(userAgent)) return "tablet";
  if (MOBILE_PATTERN.test(userAgent)) return "mobile";
  if (DESKTOP_PATTERN.test(userAgent)) return "desktop";
  return "unknown";
}
