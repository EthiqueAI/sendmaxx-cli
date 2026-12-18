import type { Command } from "commander";
import { readFileSync } from "fs";
import chalk from "chalk";
import { api } from "../client.js";
import {
  chunk,
  exitCodeFor,
  hasPeopleOptions,
  MAX_PEOPLE,
  mergeResponses,
  peopleFromOptions,
  summaryLine,
  type AddPeopleResponse,
  type PeopleOptions,
  type PersonResult,
} from "./audience-people.js";
import { print, fail, ok, formatDate, type Format } from "../output.js";
import {
  addPaginationOptions,
  addSortOptions,
  collectValues,
  extractPaginated,
  paginationFooter,
  paginationParams,
  sortParams,
  type PaginationOpts,
} from "../pagination.js";

// ── list: search, filters, sort ─────────────────────────────────────────────

const CAMPAIGN_SORT_KEYS = [
  "created",
  "activity",
  "last_sent",
  "first_sent",
  "name",
  "sent",
  "open",
  "click",
  "reply",
  "meetings",
] as const;

const CAMPAIGN_STATUSES = ["draft", "active", "paused", "completed"];

const WHEN_HELP =
  "in: today, 7d, 30d or 90d (counting today), a day (2026-12-01) or a range (2026-12-01..2026-12-15). Days are this machine's time zone";

type CampaignListOpts = PaginationOpts & {
  search?: string;
  status?: string;
  list: string[];
  icp: string[];
  createdBy: string[];
  sent?: string;
  created?: string;
  sort?: string;
  order?: string;
  includeArchived?: boolean;
  archivedOnly?: boolean;
};

/** `today`, `7d`, `2026-12-01` or `2026-12-01..2026-12-15`: checked here so a typo never reaches the server. */
function checkWhen(flag: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  const day = /^\d{4}-\d{2}-\d{2}$/;
  const parts = v.split("..");
  const valid =
    ["today", "7d", "30d", "90d"].includes(v) ||
    day.test(v) ||
    (parts.length === 2 && parts.every((p) => day.test(p)));
  if (!valid) {
    fail(`Invalid ${flag} "${value}". Use today, 7d, 30d or 90d, a day (2026-12-01) or a range (2026-12-01..2026-12-15).`);
  }
  return v;
}

function isFiltered(opts: CampaignListOpts): boolean {
  return Boolean(
    opts.search?.trim() ||
      opts.status ||
      opts.list.length ||
      opts.icp.length ||
      opts.createdBy.length ||
      opts.sent ||
      opts.created ||
      opts.sort ||
      opts.order,
  );
}

/** The query for GET /api/campaigns. Validates what it can before any request goes out. */
function campaignListParams(opts: CampaignListOpts): Record<string, string> {
  const status = opts.status?.trim().toLowerCase();
  if (status && !CAMPAIGN_STATUSES.includes(status)) {
    fail(`Invalid --status "${opts.status}". Use one of: ${CAMPAIGN_STATUSES.join(", ")}.`);
  }
  const sent = checkWhen("--sent", opts.sent);
  const created = checkWhen("--created", opts.created);
  const params: Record<string, string> = {
    ...paginationParams(opts),
    ...sortParams(opts, CAMPAIGN_SORT_KEYS, fail),
    // The list is for finding a campaign; `campaigns get` has the steps.
    include_steps: "0",
  };
  if (opts.search?.trim()) params.search = opts.search.trim();
  if (status) params.status = status;
  if (opts.list.length) params.list = opts.list.join(",");
  if (opts.icp.length) params.icp = opts.icp.join(",");
  if (opts.createdBy.length) params.created_by = opts.createdBy.join(",");
  if (sent) params.sent = sent;
  if (created) params.created = created;
  // Days are the user's, so "today" is today where they are, not on the server.
  if (sent || created) params.tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (opts.includeArchived) params.include_archived = "1";
  if (opts.archivedOnly) params.archived_only = "1";
  return params;
}

type CampaignStep = {
  subjectA: string;
  subjectB?: string | null;
  bodyHtml: string;
  bodyText?: string | null;
  delayDays?: number;
};

function loadSteps(stepsFile: string): CampaignStep[] {
  const parsed = JSON.parse(readFileSync(stepsFile, "utf8"));
  const arr: unknown[] = Array.isArray(parsed) ? parsed : (parsed as { steps?: unknown[] }).steps ?? [];
  if (!Array.isArray(arr) || arr.length === 0) {
    fail(`No steps found in ${stepsFile}. Expected a JSON array of { subjectA, bodyHtml, delayDays?, subjectB?, bodyText? }.`);
  }
  for (const [i, s] of arr.entries()) {
    const step = s as Partial<CampaignStep>;
    if (!step.subjectA || typeof step.subjectA !== "string") {
      fail(`Step ${i}: subjectA is required and must be a string.`);
    }
    if (!step.bodyHtml || typeof step.bodyHtml !== "string") {
      fail(`Step ${i}: bodyHtml is required and must be a string.`);
    }
  }
  return arr as CampaignStep[];
}

function splitCsv(s: string): string[] {
  return s.split(",").map((x) => x.trim()).filter(Boolean);
}

type CampaignDetail = {
  id?: string;
  name?: string;
  status?: string;
  abTestEnabled?: number | boolean;
  createdBy?: string;
  createdAt?: number;
  updatedAt?: number;
  contactCount?: number;
  totalSent?: number;
  totalOpened?: number;
  totalClicked?: number;
  totalReplied?: number;
  totalMeeting?: number;
  totalBounced?: number;
  steps?: Array<{
    stepIndex?: number;
    delayDays?: number;
    subjectA?: string;
    subjectB?: string;
    bodyText?: string;
    bodyHtml?: string;
  }>;
};

const STATUS_COLORS: Record<string, (s: string) => string> = {
  draft: chalk.gray,
  scheduled: chalk.cyan,
  active: chalk.green,
  paused: chalk.yellow,
  completed: chalk.blue,
};

function fmtDate(ms?: number): string | null {
  if (!ms) return null;
  return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function bar(pct: number, width = 20): string {
  const filled = Math.max(0, Math.min(width, Math.round((pct / 100) * width)));
  return chalk.cyan("█".repeat(filled)) + chalk.gray("░".repeat(width - filled));
}

function preview(text: string, max = 140): string {
  const collapsed = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return collapsed.length > max ? collapsed.slice(0, max) + "…" : collapsed;
}

function renderCampaignDetail(c: CampaignDetail): string {
  const lines: string[] = [""];
  const status = c.status ?? "unknown";
  const colorStatus = (STATUS_COLORS[status] ?? chalk.white)(status.toUpperCase());

  lines.push(chalk.bold(c.name ?? "(untitled)") + "  " + colorStatus);
  lines.push(chalk.dim(c.id ?? ""));

  const meta: string[] = [];
  const created = fmtDate(c.createdAt);
  const updated = fmtDate(c.updatedAt);
  if (created) meta.push("Created " + created);
  if (updated && updated !== created) meta.push("Updated " + updated);
  if (c.contactCount != null) meta.push(`${c.contactCount} contact${c.contactCount === 1 ? "" : "s"}`);
  if (c.abTestEnabled) meta.push("A/B testing");
  if (meta.length) lines.push(chalk.dim(meta.join(" · ")));
  lines.push("");

  // Performance
  const denom = c.totalSent ?? 0;
  const pct = (n: number) => (denom > 0 ? Math.round((n / denom) * 100) : 0);
  lines.push(chalk.bold("Performance"));
  if (denom === 0) {
    lines.push(chalk.dim("  No sends yet."));
  } else {
    const rows: Array<[string, number]> = [
      ["Sent", c.totalSent ?? 0],
      ["Opened", c.totalOpened ?? 0],
      ["Clicked", c.totalClicked ?? 0],
      ["Replied", c.totalReplied ?? 0],
      ["Meetings", c.totalMeeting ?? 0],
      ["Bounced", c.totalBounced ?? 0],
    ];
    for (const [label, n] of rows) {
      const p = label === "Sent" ? 100 : pct(n);
      lines.push(`  ${label.padEnd(9)} ${String(n).padStart(5)}  ${bar(p)} ${chalk.dim(`${p}%`)}`);
    }
  }
  lines.push("");

  // Steps
  const steps = (c.steps ?? []).slice().sort((a, b) => (a.stepIndex ?? 0) - (b.stepIndex ?? 0));
  lines.push(chalk.bold(`Steps (${steps.length})`));
  if (steps.length === 0) {
    lines.push(chalk.dim("  No steps yet."));
  } else {
    for (const [i, s] of steps.entries()) {
      const num = String(i + 1).padStart(2);
      const delay = s.delayDays === 0 || s.delayDays == null ? "Day 0" : `Day ${s.delayDays}`;
      const subj = s.subjectA ?? "(no subject)";
      lines.push(`  ${chalk.cyan(num)}  ${chalk.dim(delay.padEnd(7))}  ${chalk.bold(subj)}`);
      if (s.subjectB) lines.push(`      ${chalk.dim("B:")} ${chalk.dim(s.subjectB)}`);
      const body = s.bodyText ?? s.bodyHtml;
      if (body) lines.push(`      ${chalk.dim(preview(body))}`);
      if (i < steps.length - 1) lines.push("");
    }
  }
  lines.push("");

  return lines.join("\n");
}

async function addPeopleByEmail(id: string, opts: PeopleOptions, fmt: Format): Promise<void> {
  let people: Record<string, unknown>[];
  try {
    people = peopleFromOptions(opts);
  } catch (err) {
    return fail((err as Error).message);
  }
  const responses: AddPeopleResponse[] = [];
  for (const batch of chunk(people, MAX_PEOPLE)) {
    const result = await api<AddPeopleResponse>("POST", `/api/campaigns/${id}/audience/people`, {
      people: batch,
      preview: !!opts.dryRun,
    });
    if (result.error) return fail(result.error.error);
    responses.push(result.data);
  }
  const merged = mergeResponses(responses);
  if (fmt === "json") {
    print(merged, fmt);
  } else {
    print(merged.results, fmt, {
      head: ["Email", "Name", "Status", "Situation", "Message"],
      rows: (r: PersonResult) => [
        r.email,
        r.contact ? `${r.contact.firstName ?? ""} ${r.contact.lastName ?? ""}`.trim() : "",
        r.status,
        r.situation,
        r.message,
      ],
    });
  }
  ok(summaryLine(merged));
  // exitCode, not exit(): exit() drops stdout still queued for a slow pipe.
  process.exitCode = exitCodeFor(merged.summary);
}

export function registerCampaigns(program: Command): void {
  const campaigns = program.command("campaigns").description("Manage campaigns");

  const listCmd = campaigns
    .command("list")
    .description("List campaigns, newest first. Search, filter and sort like the Campaigns page.")
    .option("--search <text>", "Match campaign names, step subjects and list names (and who made it, in org mode)")
    .option("--status <status>", "draft | active | paused | completed")
    .option(
      "--list <id-or-name>",
      "Recipients came from this list, by id or exact name (see `sendmaxx lists list`). Repeat or comma-separate for several (any of them)",
      collectValues,
      [],
    )
    .option(
      "--icp <slug-or-name>",
      "Recipients came from a list for this ICP, by slug or exact name. Repeat for several (any of them)",
      collectValues,
      [],
    )
    .option(
      "--created-by <email>",
      'Made by this person: an email, or "me". Repeat for several (any of them)',
      collectValues,
      [],
    )
    .option("--sent <when>", `Sent at least one email ${WHEN_HELP}`)
    .option("--created <when>", `Created ${WHEN_HELP}`)
    .option("--include-archived", "Include archived campaigns (default: active only)")
    .option("--archived-only", "Only return archived campaigns");
  addSortOptions(
    listCmd,
    CAMPAIGN_SORT_KEYS,
    "activity = last edited; open, click and reply are rates. Default: created, newest first.",
  );
  addPaginationOptions(listCmd);
  listCmd.action(async (opts: CampaignListOpts) => {
    const fmt: Format = program.opts().pretty ? "pretty" : "json";
    const filtered = isFiltered(opts);
    const result = await api<unknown>("GET", "/api/campaigns", undefined, campaignListParams(opts));
    if (result.error) return fail(result.error.error);
    const data = result.data as { query?: unknown; closeMatches?: boolean };
    // An older server ignores these params and answers with every campaign.
    if (filtered && data.query === undefined) {
      return fail(
        "This Sendmaxx server can't search or filter campaigns yet, so nothing was filtered. Run `campaigns list` without filters, or try again once the server is updated.",
      );
    }
    const { items, meta } = extractPaginated<Record<string, unknown>>(result.data, "campaigns");
    if (fmt === "json") {
      print(result.data, fmt);
    } else {
      if (data.closeMatches) console.error(`No exact matches for "${opts.search}". Showing close matches.`);
      print(items, fmt, {
        head: ["ID", "Name", "Status", "Last sent", "Sent", "Opened", "Replied"],
        rows: (c: Record<string, unknown>) => [
          String(c.id ?? "").slice(0, 8),
          String(c.name ?? ""),
          String(c.status ?? ""),
          formatDate(c.lastSentAt),
          String(c.totalSent ?? 0),
          String(c.totalOpened ?? 0),
          String(c.totalReplied ?? 0),
        ],
      });
      const footer = paginationFooter(meta);
      if (footer) console.error(footer);
    }
  });

  campaigns
    .command("get <id>")
    .description("Get campaign details")
    .action(async (id: string) => {
      const fmt: Format = program.opts().pretty ? "pretty" : "json";
      const result = await api<CampaignDetail>("GET", `/api/campaigns/${id}`);
      if (result.error) return fail(result.error.error);
      if (fmt === "pretty") {
        console.log(renderCampaignDetail(result.data));
      } else {
        print(result.data, fmt);
      }
    });

  campaigns
    .command("create")
    .description("Create a campaign")
    .requiredOption("--name <name>", "Campaign name")
    .option("--steps-file <path>", "Path to JSON file with campaign steps (see `campaigns update --help` for schema)")
    .option("--ab-test", "Enable A/B subject testing")
    .action(async (opts: { name: string; stepsFile?: string; abTest?: boolean }) => {
      const fmt: Format = program.opts().pretty ? "pretty" : "json";
      const body: Record<string, unknown> = { name: opts.name };
      if (opts.abTest) body.abTestEnabled = true;
      if (opts.stepsFile) body.steps = loadSteps(opts.stepsFile);
      const result = await api<unknown>("POST", "/api/campaigns", body);
      if (result.error) return fail(result.error.error);
      print(result.data, fmt);
    });

  campaigns
    .command("update <id>")
    .description(`Update a campaign's name, A/B flag, or steps.

  Steps schema (JSON array; sending steps REPLACES all existing steps):
    [
      {
        "subjectA":   "Quick question about {{company|your team}}",  // required, merge fields allowed
        "subjectB":   "30 seconds, {{first_name|there}}?",           // optional A/B variant subject
        "bodyHtml":   "Hi {{first_name}},\\n\\nSaw {{company}} is hiring…",  // required, markdown
        "bodyText":   "Hi {{first_name}}, saw {{company}} is hiring…",  // optional plain-text fallback
        "delayDays":  3                                             // optional, default 0
      }
    ]

  Merge fields (case-insensitive, in subjects and bodies):
    {{first_name}}  (falls back to "there"),  {{last_name}},
    {{name}}        (falls back to "there"; just the last name if there is no first name),
    {{company}}     (falls back to "your company"),  {{title}}.
  Set your own fallback after a pipe: {{company|your team}}. {{company|}} sends nothing
  when it's missing. A blank value counts as missing.

  Anything else in double braces, like {{role}}, is refused: launch and resume fail, and so
  does editing the steps of a campaign that has launched. The error names the step:
    Step 2 uses {{role}}, which isn't a variable. Use first_name, last_name, name, company or title.`)
    .option("--name <name>", "New name")
    .option("--ab-test", "Enable A/B subject testing")
    .option("--no-ab-test", "Disable A/B subject testing")
    .option("--steps-file <path>", "Path to JSON file with new steps (replaces all)")
    .action(async (id: string, opts: { name?: string; abTest?: boolean; stepsFile?: string }) => {
      const fmt: Format = program.opts().pretty ? "pretty" : "json";
      const body: Record<string, unknown> = {};
      if (opts.name !== undefined) body.name = opts.name;
      if (opts.abTest !== undefined) body.abTestEnabled = opts.abTest;
      if (opts.stepsFile) body.steps = loadSteps(opts.stepsFile);
      if (Object.keys(body).length === 0) return fail("No fields to update. Pass --name, --ab-test/--no-ab-test, or --steps-file.");
      const result = await api<unknown>("PATCH", `/api/campaigns/${id}`, body);
      if (result.error) return fail(result.error.error);
      print(result.data, fmt);
    });

  campaigns
    .command("archive <id>")
    .description("Archive a campaign. Hidden from default views; restorable. If active, it's auto-paused first.")
    .action(async (id: string) => {
      const result = await api<{ ok: boolean; archivedAt?: number; autoPaused?: boolean; alreadyArchived?: boolean }>(
        "POST",
        `/api/campaigns/${id}/archive`,
      );
      if (result.error) return fail(result.error.error);
      if (result.data.alreadyArchived) ok(`Already archived: ${id}`);
      else if (result.data.autoPaused) ok(`Archived ${id} (auto-paused active campaign)`);
      else ok(`Archived ${id}`);
      process.stdout.write(JSON.stringify(result.data) + "\n");
    });

  campaigns
    .command("restore <id>")
    .description("Restore an archived campaign. Status stays paused — use `campaigns resume` to start sending again.")
    .action(async (id: string) => {
      const result = await api<{ ok: boolean; status?: string; alreadyActive?: boolean }>(
        "POST",
        `/api/campaigns/${id}/restore`,
      );
      if (result.error) return fail(result.error.error);
      if (result.data.alreadyActive) ok(`Already active: ${id}`);
      else ok(`Restored ${id} (status: ${result.data.status ?? "unknown"})`);
      process.stdout.write(JSON.stringify(result.data) + "\n");
    });

  campaigns
    .command("delete <id>")
    .description("Hard-delete a campaign and all its sent emails, clicks, replies. Cannot be undone. Prefer `campaigns archive`.")
    .requiredOption("--yes", "Confirm deletion")
    .action(async (id: string) => {
      const result = await api<unknown>("DELETE", `/api/campaigns/${id}`);
      if (result.error) return fail(result.error.error);
      ok(`Deleted campaign ${id}`);
      process.stdout.write(JSON.stringify({ ok: true }) + "\n");
    });

  campaigns
    .command("launch <id>")
    .description(
      "Start sending to everyone in the audience who hasn't started yet. Recipients already in progress or finished are never emailed again, so launching a running or finished campaign only starts contacts added since. Refused while paused (use resume) or archived.",
    )
    .option("--contacts <ids>", "Comma-separated contact IDs to enroll at launch (in addition to existing audience)")
    .action(async (id: string, opts: { contacts?: string }) => {
      const body: Record<string, unknown> = {};
      if (opts.contacts) body.contactIds = splitCsv(opts.contacts);
      const result = await api<{ ok: boolean; started?: number; audience?: number; enrolled: number }>(
        "POST",
        `/api/campaigns/${id}/launch`,
        body,
      );
      if (result.error) return fail(result.error.error);
      const started = result.data.started ?? result.data.enrolled;
      const audience = result.data.audience != null ? ` (audience ${result.data.audience})` : "";
      ok(`Launched. Sending to ${started} new recipient(s)${audience}.`);
      process.stdout.write(JSON.stringify(result.data) + "\n");
    });

  campaigns
    .command("pause <id>")
    .description(
      "Pause a running campaign. Nothing is sent for it until you resume, including emails already due; recipients keep their place.",
    )
    .action(async (id: string) => {
      const result = await api<{ ok: boolean; status?: string; changed?: boolean }>("POST", `/api/campaigns/${id}/pause`);
      if (result.error) return fail(result.error.error);
      ok(result.data.changed === false ? `Already paused: ${id}` : `Paused ${id}`);
      process.stdout.write(JSON.stringify(result.data) + "\n");
    });

  campaigns
    .command("resume <id>")
    .description(
      "Resume a paused campaign; recipients carry on where they stopped. Creator-only, like launch. Refused for archived campaigns (restore first), and while a step or approved override uses an unknown {{variable}}: fix it with `campaigns update`, then resume.",
    )
    .action(async (id: string) => {
      const result = await api<{ ok: boolean; status?: string; changed?: boolean }>("POST", `/api/campaigns/${id}/resume`);
      if (result.error) return fail(result.error.error);
      if (result.data.status === "completed") ok(`Everyone in ${id} had already finished, so it's now completed.`);
      else ok(result.data.changed === false ? `Already active: ${id}` : `Resumed ${id}`);
      process.stdout.write(JSON.stringify(result.data) + "\n");
    });

  // --- audience ---------------------------------------------------------
  const audience = campaigns.command("audience").description("Manage a campaign's audience (contacts enrolled in the campaign)");

  audience
    .command("show <id>")
    .description("Show the current audience: per-contact rows and list-source summary")
    .action(async (id: string) => {
      const fmt: Format = program.opts().pretty ? "pretty" : "json";
      const result = await api<{ contacts: Record<string, unknown>[]; lists: Record<string, unknown>[]; individualCount?: number; totalCount?: number }>(
        "GET",
        `/api/campaigns/${id}/audience`,
      );
      if (result.error) return fail(result.error.error);
      if (fmt === "json") {
        print(result.data, fmt);
      } else {
        print(result.data.contacts, fmt, {
          head: ["CC ID", "Email", "Name", "Company", "Status", "Source list"],
          rows: (c: Record<string, unknown>) => [
            String(c.campaignContactId ?? "").slice(0, 8),
            String(c.email ?? ""),
            `${c.firstName ?? ""} ${c.lastName ?? ""}`.trim(),
            String(c.company ?? "—"),
            String(c.status ?? ""),
            c.sourceListId ? String(c.sourceListId).slice(0, 8) : "—",
          ],
        });
        const lists = result.data.lists ?? [];
        if (lists.length > 0) {
          console.error("\nSource lists:");
          for (const l of lists) console.error(`  ${l.listId} — ${l.name} (${l.count})`);
        }
        if (result.data.individualCount != null) {
          console.error(`\n${result.data.totalCount} total · ${result.data.individualCount} added individually`);
        }
      }
    });

  audience
    .command("add <id>")
    .description(
      "Add contacts to a campaign's audience: existing ones by --contacts and/or --list, or people by email (--email, --json or --file), creating, using, updating or restoring the contact. People by email that need a decision are left untouched and listed with their choices (exit code 2); answer with --resolution, or a resolution on each person in the file.",
    )
    .option("--contacts <ids>", "Comma-separated contact IDs")
    .option("--list <listId>", "List ID — snapshots current members (smart/tagged/icp lists are resolved now)")
    .option("--email <email>", "Add one person by email")
    .option("--first-name <name>", "First name, with --email")
    .option("--last-name <name>", "Last name, with --email")
    .option("--company <company>", "Company, with --email")
    .option("--title <title>", "Job title, with --email")
    .option("--json <json>", "A person or an array of people as JSON: { email, firstName, ..., resolution? }")
    .option("--file <path>", "JSON file with a person or an array of people")
    .option("--resolution <choice>", "Answer for the --email person: use_existing | update | restore | restore_and_update")
    .option("--dry-run", "Show what would happen to each person without changing anything")
    .action(async (id: string, opts: { contacts?: string; list?: string } & PeopleOptions) => {
      if (hasPeopleOptions(opts)) {
        if (opts.contacts || opts.list)
          return fail("Add people by email in a separate call from --contacts or --list.");
        return addPeopleByEmail(id, opts, program.opts().pretty ? "pretty" : "json");
      }
      if (!opts.contacts && !opts.list) return fail("Provide --contacts and/or --list, or --email, --json or --file.");
      const body: Record<string, unknown> = {};
      if (opts.contacts) body.contactIds = splitCsv(opts.contacts);
      if (opts.list) body.listId = opts.list;
      const result = await api<{ ok: boolean; added: number }>("POST", `/api/campaigns/${id}/audience`, body);
      if (result.error) return fail(result.error.error);
      ok(`Added ${result.data.added} contact(s) to audience`);
      process.stdout.write(JSON.stringify(result.data) + "\n");
    });

  audience
    .command("remove <id>")
    .description("Remove contacts from a campaign's audience. Provide --cc-ids OR --list.")
    .option("--cc-ids <ids>", "Comma-separated campaignContact IDs (from `audience show`)")
    .option("--list <listId>", "Remove all contacts sourced from this list")
    .action(async (id: string, opts: { ccIds?: string; list?: string }) => {
      if (!opts.ccIds && !opts.list) return fail("Provide --cc-ids and/or --list.");
      const body: Record<string, unknown> = {};
      if (opts.ccIds) body.campaignContactIds = splitCsv(opts.ccIds);
      if (opts.list) body.listId = opts.list;
      const result = await api<{ ok: boolean; removed: number }>("DELETE", `/api/campaigns/${id}/audience`, body);
      if (result.error) return fail(result.error.error);
      ok(`Removed ${result.data.removed} contact(s) from audience`);
      process.stdout.write(JSON.stringify(result.data) + "\n");
    });

  // --- recipients (read-only per-recipient engagement) -----------------
  campaigns
    .command("recipients <id>")
    .description("List recipients with per-recipient engagement (sends, opens, clicks, replies)")
    .action(async (id: string) => {
      const fmt: Format = program.opts().pretty ? "pretty" : "json";
      const result = await api<Record<string, unknown>[]>("GET", `/api/campaigns/${id}/recipients`);
      if (result.error) return fail(result.error.error);
      if (fmt === "json") {
        print(result.data, fmt);
      } else {
        print(result.data, fmt, {
          head: ["Email", "Name", "Status", "Step", "Sent", "Opens", "Clicks", "Replied"],
          rows: (r: Record<string, unknown>) => [
            String(r.email ?? ""),
            `${r.firstName ?? ""} ${r.lastName ?? ""}`.trim(),
            String(r.status ?? ""),
            String(r.currentStep ?? 0),
            String(r.emailsSent ?? 0),
            String(r.opens ?? 0),
            String(r.clicks ?? 0),
            r.replied ? "yes" : "no",
          ],
        });
      }
    });

  campaigns
    .command("recipient-stage <ccId>")
    .description("Update the stage of a single recipient (campaign-contact). Stage is a free-form label.")
    .requiredOption("--stage <stage>", "New stage label")
    .action(async (ccId: string, opts: { stage: string }) => {
      const result = await api<unknown>("PATCH", `/api/campaign-contacts/${ccId}`, { stage: opts.stage });
      if (result.error) return fail(result.error.error);
      ok(`Updated stage on ${ccId}`);
      process.stdout.write(JSON.stringify({ ok: true, ccId, stage: opts.stage }) + "\n");
    });

  campaigns
    .command("performance <id>")
    .description("Get campaign performance metrics")
    .action(async (id: string) => {
      const fmt: Format = program.opts().pretty ? "pretty" : "json";
      const result = await api<unknown>("GET", `/api/campaigns/${id}/analytics`);
      if (result.error) return fail(result.error.error);
      print(result.data, fmt);
    });
}
