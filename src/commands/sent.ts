import type { Command } from "commander";
import chalk from "chalk";
import { api } from "../client.js";
import { print, type Format } from "../output.js";

/**
 * `sendmaxx sent get <id...>`: emails as the recipient got them, read from the
 * sender's Gmail with tracking taken out. The ids are the `sentEmailId` of
 * "sent" events in `sendmaxx contacts timeline`. Not to be confused with
 * `sendmaxx emails`, which drafts and sends personal emails.
 */

type Sender = { email: string; name: string | null; isViewer: boolean };

type Answer =
  | {
      email: {
        id: string;
        subject: string;
        to: string;
        sentAt: number;
        html: string | null;
        text: string | null;
        sender: Sender;
        campaign: { id: string; name: string } | null;
        step: number | null;
      };
    }
  | {
      email: null;
      unavailable: "no_copy" | "missing" | "signed_out";
      sender: Sender | null;
    };

type Result =
  | {
      id: string;
      subject: string;
      from: { email: string; name: string | null };
      to: string;
      sentAt: number;
      campaign: { id: string; name: string } | null;
      step: number | null;
      text: string;
      html?: string | null;
    }
  | { id: string; unavailable: string; reason: string }
  | { id: string; error: string };

/** How many emails to read from Gmail at once. */
const PARALLEL = 4;

/** A readable plain-text body from an HTML-only email (older sends had no text part). */
function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|blockquote)>/gi, "\n\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<\/li>/gi, "\n")
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
      const text = label.replace(/<[^>]+>/g, "").trim();
      return text && text !== href ? `${text} (${href})` : href;
    })
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function whose(sender: Sender | null): string {
  if (!sender || sender.isViewer) return "your";
  return `${sender.name || sender.email}'s`;
}

function reasonFor(answer: Extract<Answer, { email: null }>): string {
  const { unavailable, sender } = answer;
  if (unavailable === "missing") return `It's no longer in ${whose(sender)} Gmail.`;
  if (unavailable === "no_copy") {
    return "It was sent before Sendmaxx could open sent emails, so it can't be read.";
  }
  return !sender || sender.isViewer
    ? "Couldn't open it: reconnect Gmail in Sendmaxx settings, then try again."
    : `Couldn't open it: ${sender.name || sender.email} needs to reconnect Gmail.`;
}

async function read(id: string, withHtml: boolean): Promise<Result> {
  const result = await api<Answer>("GET", `/api/sent-emails/${encodeURIComponent(id)}`);
  if (result.error) {
    const { status, error } = result.error;
    if (status === 404) {
      return { id, error: "No sent email with this id. Ids are the sentEmailId of sent events in `sendmaxx contacts timeline`." };
    }
    if (status === 403) return { id, error: "You can't read this email: it was sent by a teammate in user mode." };
    return { id, error };
  }
  const answer = result.data;
  if (!answer.email) return { id, unavailable: answer.unavailable, reason: reasonFor(answer) };
  const e = answer.email;
  return {
    id: e.id,
    subject: e.subject,
    from: { email: e.sender.email, name: e.sender.name },
    to: e.to,
    sentAt: e.sentAt,
    campaign: e.campaign,
    step: e.step,
    text: e.text?.trim() || (e.html ? htmlToText(e.html) : ""),
    ...(withHtml ? { html: e.html } : {}),
  };
}

/** Reads every id, a few at a time, keeping the order they were given in. */
async function readAll(ids: string[], withHtml: boolean): Promise<Result[]> {
  const results: Result[] = new Array(ids.length);
  let next = 0;
  async function worker() {
    while (next < ids.length) {
      const i = next++;
      results[i] = await read(ids[i], withHtml);
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, ids.length) }, worker));
  return results;
}

function render(r: Result): string {
  if ("error" in r) return chalk.red(`${r.id}: ${r.error}`);
  if ("unavailable" in r) return chalk.yellow(`${r.id}: ${r.reason}`);
  const from = r.from.name ? `${r.from.name} <${r.from.email}>` : r.from.email;
  const lines = [
    chalk.bold(r.subject || "(no subject)"),
    chalk.dim(`From ${from} to ${r.to}, ${new Date(r.sentAt).toLocaleString()}`),
  ];
  if (r.campaign) {
    lines.push(chalk.dim(`Campaign: ${r.campaign.name}${r.step ? `, step ${r.step}` : ""}`));
  }
  lines.push("", r.text || chalk.dim("This email has no text."));
  return lines.join("\n");
}

export function registerSent(program: Command): void {
  const sent = program
    .command("sent")
    .description("Read emails already sent, as the recipient got them (from the sender's Gmail)");

  sent
    .command("get <ids...>")
    .description(
      "Read one or more sent emails by id: the sentEmailId of sent events in `sendmaxx contacts timeline`. One id prints an object, several an array. Exits 1 if any id couldn't be read; an email Gmail can't show comes back with `unavailable` and a reason.",
    )
    .option("--html", "Include the HTML body (tracking removed) as well as the text")
    .action(async (ids: string[], opts: { html?: boolean }) => {
      const fmt: Format = program.opts().pretty ? "pretty" : "json";
      const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
      const results = await readAll(unique, Boolean(opts.html));
      if (fmt === "pretty") {
        console.log(results.map(render).join(`\n\n${chalk.dim("─".repeat(40))}\n\n`));
      } else {
        print(results.length === 1 ? results[0] : results, fmt);
      }
      if (results.some((r) => "error" in r)) process.exitCode = 1;
    });
}
