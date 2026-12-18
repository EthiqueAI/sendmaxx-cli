import { readFileSync } from "fs";

/**
 * Adding people to a campaign by email: `campaigns audience add <id> --email …`
 * or `--json` / `--file`. The server never decides for the user: each person
 * comes back with a situation and a status, and anyone who needs a decision is
 * left untouched with the choices to send back as `resolution`. The exit code
 * is 2 when at least one person needs a decision.
 *
 * These types mirror the server's (turbosend lib/campaigns/add-people-types.ts).
 */

export const RESOLUTIONS = ["use_existing", "update", "restore", "restore_and_update"] as const;
export const MAX_PEOPLE = 500;

export type PersonResult = {
  email: string;
  status: "added" | "ready" | "needs_decision" | "skipped";
  situation: string;
  message: string;
  choices?: string[];
  contact?: {
    id?: string;
    email: string;
    firstName: string | null;
    lastName: string | null;
    company: string | null;
    title: string | null;
  };
  differences?: { field: string; current: string | number | null; yours: string | number }[];
  otherCampaigns?: number;
  heldEmails?: number;
  campaignContactId?: string;
  did?: Record<string, unknown>;
};

export type AddPeopleSummary = { added: number; ready: number; needsDecision: number; skipped: number };
export type AddPeopleResponse = { preview: boolean; results: PersonResult[]; summary: AddPeopleSummary };

export type PeopleOptions = {
  email?: string;
  firstName?: string;
  lastName?: string;
  company?: string;
  title?: string;
  json?: string;
  file?: string;
  resolution?: string;
  dryRun?: boolean;
};

export function hasPeopleOptions(o: PeopleOptions): boolean {
  return [o.email, o.firstName, o.lastName, o.company, o.title, o.json, o.file, o.resolution].some(
    (v) => v !== undefined,
  ) || !!o.dryRun;
}

/** The people to send, from the options. Throws an Error with a user-facing message. */
export function peopleFromOptions(o: PeopleOptions): Record<string, unknown>[] {
  const sources = [o.email, o.json, o.file].filter((v) => v !== undefined).length;
  if (sources > 1) throw new Error("Use --email, --json or --file, not more than one.");
  if (o.resolution !== undefined && o.email === undefined)
    throw new Error("Use --resolution with --email. In a file, put a resolution on each person.");
  if (o.resolution !== undefined && !(RESOLUTIONS as readonly string[]).includes(o.resolution))
    throw new Error("--resolution must be use_existing, update, restore or restore_and_update.");

  if (o.email !== undefined) {
    const person: Record<string, unknown> = { email: o.email };
    if (o.firstName !== undefined) person.firstName = o.firstName;
    if (o.lastName !== undefined) person.lastName = o.lastName;
    if (o.company !== undefined) person.company = o.company;
    if (o.title !== undefined) person.title = o.title;
    if (o.resolution !== undefined) person.resolution = o.resolution;
    return [person];
  }

  if (o.json === undefined && o.file === undefined)
    throw new Error("Provide --email, --json or --file.");
  const text = o.file !== undefined ? readFileSync(o.file, "utf8") : o.json!;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Expected a person object or an array of them.");
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  if (list.length === 0 || list.some((p) => !p || typeof p !== "object" || Array.isArray(p)))
    throw new Error("Expected a person object or an array of them.");
  return list as Record<string, unknown>[];
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function mergeResponses(rs: AddPeopleResponse[]): AddPeopleResponse {
  const summary: AddPeopleSummary = { added: 0, ready: 0, needsDecision: 0, skipped: 0 };
  for (const r of rs) {
    summary.added += r.summary.added;
    summary.ready += r.summary.ready;
    summary.needsDecision += r.summary.needsDecision;
    summary.skipped += r.summary.skipped;
  }
  return {
    preview: rs.some((r) => r.preview),
    results: rs.flatMap((r) => r.results),
    summary,
  };
}

export function exitCodeFor(s: AddPeopleSummary): 0 | 2 {
  return s.needsDecision > 0 ? 2 : 0;
}

/** "Added 2, 1 needs your decision, 0 skipped", or "2 ready, …" for a dry run. */
export function summaryLine(r: AddPeopleResponse): string {
  const s = r.summary;
  const first = r.preview ? `${s.ready} ready` : `Added ${s.added}`;
  return `${first}, ${s.needsDecision} need${s.needsDecision === 1 ? "s" : ""} your decision, ${s.skipped} skipped`;
}
