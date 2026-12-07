import { HttpError } from "./auth";
import { samplingFor, type ResolvedOpenAI } from "./openaiKeys";
import type { ProfileFields } from "./models/Profile";
import { DEFAULT_RESUME_PROMPT } from "./resumePrompt";
import { RESUME_HEADLINE } from "./headline";
import { jobKeywords, mentionsKeyword, resumeText, scoreCoverLetter, scoreResume } from "./matchScore";
import { tidyJobTitle } from "./scrape";

export type ResumeExperience = {
  company: string;
  title: string;
  location: string;
  startDate: string;
  endDate: string;
  bullets: string[];
  /** Older records: internships were written as a short description instead of bullets. */
  description?: string;
};

export type ResumeProject = { name: string; description?: string; techStack?: string[]; bullets: string[] };

export type ResumeContent = {
  fullName: string;
  headline: string;
  /** Profile's professional title at generation, shown under the name (lib/headline.ts resumeHeadline). */
  titleLine?: string;
  contact: { email: string; phone: string; linkedin: string; location: string; website: string; github?: string };
  /** One paragraph, plain text (no bold). */
  summary: string;
  skills: { category: string; items: string[] }[];
  experience: ResumeExperience[];
  projects?: ResumeProject[];
  education: { university: string; degree: string; field: string; startDate: string; endDate: string }[];
  /** Copied word for word from the profile at generation (never written by the AI); shown after Education. */
  certifications: string[];
};

export type GenerationResult = {
  company: string;
  jobTitle: string;
  jobLocation: string;
  jobDescription: string;
  resume: ResumeContent;
  coverLetter: string;
  usage: { model: string; promptTokens: number; completionTokens: number };
  /** Keyword match (lib/matchScore.ts) before and after the ATS pass; absent when the pass is off. */
  ats?: { before: number; after: number; revised: boolean };
};

/* ------------------------------------------------------------------ dates */

function monthLabel(ym: string) {
  if (!ym) return "";
  const [y, m] = ym.split("-").map(Number);
  if (!y) return ym;
  if (!m) return String(y);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

/** "May 2023 - Present" / "June 2020 - December 2022" (ASCII hyphen only). */
export function formatRange(start: string, end: string, current = false) {
  const s = monthLabel(start);
  const e = current || !end ? "Present" : monthLabel(end);
  return s ? `${s} - ${e}` : e === "Present" ? "" : e;
}

/* ------------------------------------------------------------- text rules */

const TECH_FIXES: [RegExp, string][] = [
  [/\bC\s*Plus\s*Plus\b/gi, "C++"],
  [/\bC\s*Sharp\b/gi, "C#"],
  [/\bF\s*Sharp\b/gi, "F#"],
  [/(^|[\s(,/])dot\s*net\b/gi, "$1.NET"],
  [/\bASP\.?\s*NET\b/gi, "ASP.NET"],
  [/\bnode\.?js\b/gi, "Node.js"],
  [/\bnext\.?js\b/gi, "Next.js"],
  [/\bvue\.?js\b/gi, "Vue.js"],
  [/\bjavascript\b/gi, "JavaScript"],
  [/\btypescript\b/gi, "TypeScript"],
  [/\bpostgres(ql)?\b/gi, "PostgreSQL"],
  [/\bmongo\s?db\b/gi, "MongoDB"],
  [/\bgraphql\b/gi, "GraphQL"],
  [/\bkubernetes\b/gi, "Kubernetes"],
];
const fixTech = (s: string) => TECH_FIXES.reduce((t, [re, rep]) => t.replace(re, rep), s);

/** Leftover AI-sounding words → plain ones (case kept for the first letter). */
const HUMAN_FIXES: [RegExp, string][] = [
  [/\bleverag(e|es|ed|ing)\b/gi, "us$1"],
  [/\butiliz(e|es|ed|ing)\b/gi, "us$1"],
  [/\butilization\b/gi, "usage"],
  [/\bspearheading\b/gi, "leading"],
  [/\bspearheads\b/gi, "leads"],
  [/\bspearhead(ed)?\b/gi, "led"],
  [/\bseamlessly\b/gi, "smoothly"],
  [/\bseamless\b/gi, "smooth"],
  [/\bcutting[- ]edge\b/gi, "modern"],
  [/\bstate[- ]of[- ]the[- ]art\b/gi, "modern"],
  [/\brobust\b/gi, "reliable"],
  [/\bfast[- ]paced\b/gi, "busy"],
  [/\bresults[- ]driven\b/gi, "hands-on"],
  [/\bproven track record of\b/gi, "history of"],
  [/\ba wide range of\b/gi, "many"],
  [/\bI am thrilled to\b/gi, "I'd like to"],
  [/\bI am excited to\b/gi, "I'd like to"],
  [/\bI am writing to express my interest in\b/gi, "I'm applying for"],
];
const keepCase = (from: string, to: string) => (to && /^[A-Z]/.test(from) ? to[0].toUpperCase() + to.slice(1) : to);
export const humanize = (s: string) =>
  HUMAN_FIXES.reduce((t, [re, rep]) => t.replace(re, (m: string, g1?: unknown) => keepCase(m, rep.replace("$1", typeof g1 === "string" ? g1 : ""))), s);
const ICONS = /[☀-➿\u{1F300}-\u{1FAFF}✅✔✓➤▶►⭐]/gu;

/** Resume text: no long dashes, icons, citations or links; optional **bold** kept only when allowed. */
function cleanResume(s: string, keepBold = false) {
  let t = s
    .replace(ICONS, "")
    .replace(/\s*[—―]\s*/g, ", ")
    .replace(/–/g, "-")
    .replace(/\[(\d+|source[^\]]*)\]|【[^】]*】/gi, "")
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, "$1") // markdown links → text
    .replace(/`/g, "");
  if (!keepBold) t = t.replace(/\*\*/g, "");
  return humanize(fixTech(t.replace(/[ \t]{2,}/g, " ").trim()));
}

/** Stiff letter phrasing the model still slips into → how people write it. */
const LETTER_FIXES: [RegExp, string][] = [
  [/\bI am confident that\s+/gi, "I think "],
  [/\bI would welcome the opportunity to\b/gi, "I'd be glad to"],
  [/\bI would welcome the chance to\b/gi, "I'd be glad to"],
  [/\bI am eager to\b/gi, "I'd like to"],
  [/\bI am writing to apply for\b/gi, "I'm applying for"],
  [/\bI am\b/g, "I'm"],
  [/\bI would\b/g, "I'd"],
  [/\bI have (been|worked|built|led|spent|shipped|seen|learned|found|owned|helped|done|had)\b/g, "I've $1"],
  [/\b(do|did|does|was|is|were|have|has) not\b/gi, "$1n't"],
];

/** Cover letter: plain text, no dashes of any kind, no bold, contractions. */
function cleanLetter(s: string) {
  return LETTER_FIXES.reduce((t, [re, rep]) => t.replace(re, (m: string, g1?: unknown) => keepCase(m, rep.replace("$1", typeof g1 === "string" ? g1 : ""))), humanize(fixTech(
    s
      .replace(ICONS, "")
      .replace(/\*\*|__/g, "")
      .replace(/\s*[—―–]\s*/g, ", ")
      .replace(/\s+-\s+/g, ", ")
      .replace(/^\s*[-*•]\s+/gm, "")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  )));
}

/**
 * Models sometimes separate letter paragraphs with single line breaks. Make every line its own paragraph,
 * except the sign-off ("Sincerely," + name stay together on consecutive lines).
 */
function letterParagraphBreaks(s: string) {
  const text = s.replace(/\r\n/g, "\n").trim();
  if (/\n\s*\n/.test(text) && text.split(/\n\s*\n/).length >= 3) return text;
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^(sincerely|best regards|kind regards|regards|thank you),?$/i.test(lines[i]) && lines[i + 1]) {
      out.push(`${lines[i]}\n${lines[i + 1]}`);
      i++;
    } else out.push(lines[i]);
  }
  return out.join("\n\n");
}

const stripBullet = (s: string) => s.replace(/^\s*(?:[-*•·▪]|\d+[.)])\s+/, "");
const isBullet = (s: string) => /^\s*(?:[-*•·▪]|\d+[.)])\s+/.test(s);
const unbold = (s: string) => s.replace(/\*\*/g, "").trim();

/* ---------------------------------------------------- candidate profile */

/** How each job is tailored: same job and level, title and duties reframed toward the posting. */
const EXPERIENCE_TAILORING = `For each job, keep the core of the role and its duties but align them with the target job:
- Job title: you may adjust it toward the target position while it stays the same job: keep the original level words
  exactly (never add or drop Senior, Lead, Staff, Principal, Manager, Head, Architect and the like) and keep its role
  noun (an Engineer stays an Engineer, an Analyst an Analyst). Add or swap the focus area the posting cares about, e.g.
  "Software Engineer" -> "Software Engineer, Data Platform" or "Backend Software Engineer"; "Data Analyst" -> "Data
  Analyst, Machine Learning". No company names, at most 8 words. Keep the original title when no honest focus fits.
- Duties: rewrite that job's bullets around the target job's responsibilities, technologies and keywords, built on what
  the job actually involved (its systems, domain and results). Reframe and emphasize what matches the posting; do not
  copy the original wording, and do not move work from one job to another.`;

/** The base resume passed as {{CANDIDATE_PROFILE}}. Facts here are authoritative. */
export function candidateProfileText(p: ProfileFields) {
  const lines: string[] = [];
  lines.push(`Name: ${p.fullName}`);
  const loc = p.location || [p.city, p.state].filter(Boolean).join(", ");
  if (loc) lines.push(`Location: ${loc}`);
  if (p.email) lines.push(`Email: ${p.email}`);
  if (p.phone) lines.push(`Phone: ${p.phone}`);
  if (p.linkedin) lines.push(`LinkedIn: ${p.linkedin}`);
  if (p.summary) lines.push("", "Summary:", p.summary);
  if (p.skills?.length) lines.push("", `Skills: ${p.skills.join(", ")}`);
  if (p.experience?.length) {
    lines.push("", `Experience (reverse chronological; keep these companies, locations and dates exactly). ${EXPERIENCE_TAILORING}`);
    for (const e of p.experience) {
      lines.push("", `Job title: ${e.title}`, `Company - location: ${e.company}${e.location ? ` - ${e.location}` : ""}`, `Dates: ${formatRange(e.startDate ?? "", e.endDate ?? "", !!e.current)}`);
      if (e.description) lines.push("Original responsibilities:", ...e.description.split("\n").map((l) => `• ${stripBullet(l)}`).filter((l) => l.length > 2));
    }
  }
  if (p.education?.length) {
    lines.push("", "Education:");
    for (const e of p.education) lines.push(`${e.university}${e.degree || e.field ? ` - ${[e.degree, e.field].filter(Boolean).join(", ")}` : ""}${e.startDate || e.endDate ? ` (${formatRange(e.startDate ?? "", e.endDate ?? "")})` : ""}`);
  }
  const certs = (p.certifications ?? []).map((c) => c.trim()).filter(Boolean);
  if (certs.length)
    lines.push(
      "",
      `Certifications (the application prints these itself, one line each, in a CERTIFICATIONS section after Education: do not write a certifications section, and keep the resume short enough that these ${certs.length} extra lines still fit on the one page):`,
      ...certs.map((c) => `• ${c}`)
    );
  if (p.professionalTitle) lines.push("", `Professional title: ${p.professionalTitle}`);
  if (p.about?.trim()) lines.push("", "About this candidate (background and guidance from their manager):", p.about.trim());
  if (p.resumeReference?.trim())
    lines.push(
      "",
      "Reference resume (a previous resume: use its facts, section order and emphasis as a guide; the experience and education above win on titles, companies and dates):",
      p.resumeReference.trim()
    );
  return lines.join("\n");
}

/** Cover letter rules for prompts that have none (the default prompt is resume-only). */
const letterRules = (name: string) => `- 220 to 320 words, one page, first person, plain text: no bullets, bold, links or dashes of any kind.
- Start with "Dear Hiring Manager," with nothing above it.
- First paragraph: the exact company name and position, and the concrete thing about this work that interests the
  candidate, said plainly.
- Middle: one or two short stories from the candidate's real work that match what this job needs most: what was going
  on, what they actually did, and how it turned out.
- Optionally a short paragraph on how they like to work (owning a problem end to end, finding the root cause, testing
  properly), shown through an example rather than adjectives.
- Close with one or two plain sentences and a natural request to talk.
- Complement the resume rather than repeating its bullets. Never invent employers, metrics, credentials or claims about
  the company.
- End with "Sincerely," on its own line, then "${name}".`;

/**
 * How every cover letter should sound, whatever the prompt says about its content (custom prompts included): letters
 * otherwise come out as stiff, resume-like text.
 */
const LETTER_VOICE = `COVER LETTER VOICE (applies whatever the instructions say about the letter's content)
- Write it the way a thoughtful engineer writes a short email to a hiring manager they'd like to work with: first
  person, plain everyday words, contractions (I'm, I've, I'd, didn't), sentences of mixed length. Warm and direct, not
  stiff or salesy. It should read like one particular person wrote it, not a template.
- Open with something real and specific about this job or company and why it caught the candidate's interest. Never
  open with "I am writing to", "I am excited/thrilled to apply", "As a passionate" or "With X years of experience".
- Tell one or two concrete stories from the candidate's actual work (what was going on, what they did, how it turned
  out, with a number said naturally) instead of listing skills. Never copy resume wording; retell the facts in fresh,
  plain words.
- Mention the posting's important skills where they come up naturally in those stories: at most two or three tech names
  in one sentence, never a keyword list.
- Modest and specific: show ability through what was done. No "I am confident", "I believe I would be a great fit",
  "my extensive experience", "proven track record", "a unique blend".
- Close simply ("I'd be glad to talk about how I could help with the platform work." / "Happy to talk more whenever
  suits you."). No final paragraph restating everything.
- Never use: leverage, utilize, spearhead, synergy, delve, robust, seamless, cutting-edge, innovative, dynamic,
  fast-paced, results-driven, passionate, thrilled, excited to, eager to, landscape, realm, testament, elevate, foster,
  harness, empower, pivotal, transformative, holistic, navigate, streamline, "align with", "aligns perfectly", "a wide
  range of", various, "key role", deeply, invaluable, "skill set", "meaningful impact", "contribute to your team's
  success", "I would welcome the opportunity", "pain points", "best practices", "cross-functional", instrumental.`;

/**
 * The reply layout the parser depends on. Appended when a prompt doesn't ask for the COMPANY/ROLE lines and the cover
 * letter, so every prompt yields a company, a role, a headline and a cover letter.
 * Layout only: the content and writing rules (sections, bullet counts, letter style) stay with the prompt.
 */
const outputContract = (name: string) => `

# REQUIRED OUTPUT LAYOUT (set by the application so it can read your reply; it only changes how the reply is laid
# out, it overrides any instruction about delivering a file or leaving out the cover letter, and every content and
# writing rule above still applies)

This runs automatically: nobody can answer a question before the documents are written. Where the instructions say
to ask for missing experience first, do not ask; write the strongest truthful application from the evidence given (a
transferable-skills application where direct experience is missing) and never claim the missing experience.

Reply in plain text, not a file. At the very start of your reply, output exactly these three lines:
COMPANY: [Exact company name from the job description]
ROLE: [Exact job title from the job description]
HEADLINE: [The professional headline under the candidate's name. Write it yourself: the candidate's real level and
discipline from their background, plus one or two focus areas this job cares about, e.g. "Senior Software Engineer |
Optical & AI Networking". Use the key words of the posting's job title other than its level (for "Staff Software
Engineer, AI Evaluation": "AI Evaluation") wherever the candidate's work backs them up. Do NOT copy the posting's job
title word for word, never a title or seniority the candidate hasn't held, no company names, at most 8 words.]

Then a blank line, then the resume content the instructions above ask for. Do not repeat the candidate's name or
contact details (the application adds the header). Start every section title on its own line with "# ", and keep
the words SUMMARY, SKILLS, EXPERIENCE, PROJECTS and EDUCATION in the titles of those sections (for example
"# PROFESSIONAL SUMMARY", "# TECHNICAL SKILLS"). In the skills section, write one line per category as
"Category Name: skill, skill, skill". In the experience section, write each job as a title line, a company line, a
"Location | Dates" line, then its bullets, each starting with "• ". The title line may be the job title tailored as the
candidate profile's experience rules describe (same level and role, focus aligned to this posting); this overrides any
instruction above to keep job titles word for word. In the projects section, write each project as its
name on its own line, then its lines, each starting with "• ".

Then output exactly these two lines:
---
COVER LETTER

Then a blank line, then the cover letter written as the instructions above describe, in plain text, starting at the
greeting (nothing above it). If the instructions say nothing about a cover letter, write one following these rules:
${letterRules(name)}

${LETTER_VOICE}`;

/**
 * Adds the output layout unless the prompt already asks for the header lines and the cover letter section; the letter
 * voice is added either way.
 */
export function withOutputContract(prompt: string, name: string) {
  const asksHeader = /^\s*COMPANY\s*:/m.test(prompt) && /^\s*ROLE\s*:/m.test(prompt);
  const asksLetter = /^\s*COVER LETTER\s*$/m.test(prompt);
  return asksHeader && asksLetter ? `${prompt}\n\n${LETTER_VOICE}` : prompt + outputContract(name);
}

/** Placeholders with the job in them; a prompt using them gets the job inside the prompt instead of the user message. */
const JOB_PLACEHOLDERS = ["{{JOB_DESCRIPTION_CONTENT}}", "{{JOB_DESCRIPTION_LINK}}"];

export function fillPrompt(template: string, p: ProfileFields, job?: { text: string; url?: string }) {
  return template
    .split("{{CANDIDATE_PROFILE}}").join(candidateProfileText(p))
    .split("{{CANDIDATE_EMAIL}}").join(p.email || "")
    .split("{{SIGN_OFF_NAME}}").join(p.fullName)
    .split("{{ADDITIONAL_EXPERIENCE}}").join(p.about?.trim() || "None provided.")
    .split("{{JOB_DESCRIPTION_CONTENT}}").join(job?.text ?? "")
    .split("{{JOB_DESCRIPTION_LINK}}").join(job?.url || "(not provided; pasted by the user)");
}

/* ---------------------------------------------------------------- parser */

type ParsedExperience = { title: string; companyLine: string; dates: string; bullets: string[]; description?: string };
type Parsed = {
  company: string;
  role: string;
  headline: string;
  summary: string;
  skills: string[];
  /** Skills by category, when the reply writes "Category: a, b, c" lines. */
  skillGroups: { category: string; items: string[] }[];
  experience: ParsedExperience[];
  projects: ResumeProject[];
  coverLetter: string;
};

const DATE_LINE = /((jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{4}|\b(19|20)\d{2}\b).*(present|current|now|\d{4})|^(19|20)\d{2}$/i;

/** Parses the reply (COMPANY/ROLE/HEADLINE lines, # sections, cover letter) into structured parts. Tolerant of small format drift. */
export function parseResumeGPT(raw: string): Parsed {
  const text = raw.replace(/\r\n/g, "\n").replace(/^```[a-z]*\n?|```$/gim, "");
  const head = (key: string) => unbold(new RegExp(`^\\s*\\**${key}\\**\\s*:\\s*(.+)$`, "im").exec(text)?.[1] ?? "");
  const company = head("COMPANY");
  const role = head("ROLE");
  const headline = head("HEADLINE");

  // Split resume / cover letter at "---" + "COVER LETTER" (or just the COVER LETTER label).
  const splitAt = /^\s*-{3,}\s*\n+\s*#*\s*\**COVER LETTER\**\s*:?\s*$/im.exec(text) ?? /^\s*#*\s*\**COVER LETTER\**\s*:?\s*$/im.exec(text);
  const resumePart = splitAt ? text.slice(0, splitAt.index) : text;
  let coverLetter = splitAt ? text.slice(splitAt.index + splitAt[0].length) : "";
  const dear = coverLetter.search(/^\s*Dear\b/im);
  if (dear > 0) coverLetter = coverLetter.slice(dear);

  // Sections by "# TITLE"
  const sections = new Map<string, string[]>();
  let current = "";
  for (const line of resumePart.split("\n")) {
    const h = /^\s*#{1,3}\s+(.+?)\s*$/.exec(line);
    if (h) {
      current = unbold(h[1]).toUpperCase();
      sections.set(current, []);
    } else if (current) sections.get(current)!.push(line);
  }
  const find = (...keys: string[]) => {
    for (const [k, v] of sections) if (keys.some((key) => k.includes(key))) return v;
    return [] as string[];
  };

  const summary = find("SUMMARY")
    .map((l) => stripBullet(l).trim())
    .filter(Boolean)
    .join(" ");

  const skillItems = (text: string) => [
    ...new Set(
      text
        .split(/\s*\|\s*|\s*;\s*/)
        .map((x) => unbold(x).replace(/^[^:|]{2,40}:\s*/, "").trim()) // drop "Category:" prefixes
        .flatMap((x) => (x.includes(",") && !x.includes("(") ? x.split(/\s*,\s*/) : [x]))
        .map((x) => x.replace(/\.$/, "").trim())
        .filter((x) => x && x.length < 60)
    ),
  ];
  const skillLines = find("SKILL").map((l) => unbold(stripBullet(l)).trim()).filter(Boolean);
  const skills = skillItems(skillLines.join(" | "));
  const skillGroups = skillLines
    .map((l) => /^([^:|]{2,40}):\s*(.+)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ category: m[1].trim(), items: skillItems(m[2]) }))
    .filter((g) => g.items.length);

  // Experience: header lines (title / company - location / dates) followed by bullets.
  const experience: ParsedExperience[] = [];
  let header: string[] = [];
  let cur = null as ParsedExperience | null;
  const openEntry = () => {
    const parts = header.flatMap((h) => h.split(/\s+\|\s+/)).map(unbold).filter(Boolean);
    const dates = parts.find((p) => DATE_LINE.test(p)) ?? "";
    const rest = parts.filter((p) => p !== dates);
    cur = { title: rest[0] ?? "", companyLine: rest[1] ?? "", dates, bullets: [] };
    experience.push(cur);
    header = [];
    return cur;
  };
  // A prose line (sentences) right after an entry's header lines = internship description.
  const isProse = (l: string) => l.split(/\s+/).length >= 10 && /[.!?]["')]?$/.test(l);
  for (const rawLine of find("EXPERIENCE")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (isBullet(line)) {
      if (header.length) openEntry();
      cur?.bullets.push(stripBullet(line));
    } else if (header.length >= 2 && isProse(line)) {
      openEntry().description = unbold(line);
    } else {
      header.push(line); // title, company, "location | dates" (any order, possibly "|"-joined)
    }
  }

  // Projects: **Title** / description / 3 bullets
  const projects: ResumeProject[] = [];
  let proj: ResumeProject | null = null;
  for (const rawLine of find("PROJECT")) {
    const line = rawLine.trim();
    if (!line) continue;
    const titleMatch = /^\*\*(.+?)\*\*:?$/.exec(line) ?? /^#{4,}\s*(.+)$/.exec(line);
    if (titleMatch && !isBullet(line)) {
      proj = { name: titleMatch[1].trim(), description: "", bullets: [] };
      projects.push(proj);
    } else if (isBullet(line)) {
      proj?.bullets.push(stripBullet(line));
    } else if (proj && !proj.description && !proj.bullets.length) {
      proj.description = line;
    } else if (!proj || proj.bullets.length) {
      proj = { name: unbold(line), description: "", bullets: [] }; // unbolded title fallback
      projects.push(proj);
    }
  }

  return { company, role, headline, summary, skills, skillGroups, experience, projects, coverLetter };
}

/* ------------------------------------------------------------ generation */

function norm(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Separate cover letter request, used when the main reply has none. Also returns the company and role, which such
 * replies tend to drop as well.
 */
async function writeCoverLetter(
  openai: Pick<ResolvedOpenAI, "client" | "model">,
  profile: ProfileFields,
  resume: ResumeContent,
  jobText: string,
  extraInstructions: string,
  /** The filled prompt; its cover letter instructions, if any, replace the built-in rules. */
  prompt: string
) {
  const extra = extraInstructions ? `\n\nAdditional instructions from the administrator:\n${extraInstructions}` : "";
  const rules = `Write the cover letter as the cover letter instructions in the prompt below describe (ignore its resume
instructions; the tailored resume is given in the user message). If the prompt has no cover letter instructions,
follow these rules:
${letterRules(profile.fullName)}
Use only facts from the candidate's resume and profile. Plain text, no headers above the greeting.

${LETTER_VOICE}${extra}

PROMPT:
${prompt}`;
  const resumeText = [
    `Summary: ${resume.summary}`,
    `Skills: ${resume.skills.flatMap((g) => g.items).join(", ")}`,
    ...resume.experience.map((e) => `${e.title} at ${e.company} (${formatRange(e.startDate, e.endDate, !e.endDate)}):\n${[e.description, ...e.bullets].filter(Boolean).map((b) => `- ${b}`).join("\n")}`),
  ].join("\n\n");
  try {
    const res = await openai.client.chat.completions.create({
      model: openai.model,
      ...samplingFor(openai.model, 0.7),
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: `You write cover letters for senior software engineers. Reply with JSON: {"company": string, "role": string, "coverLetter": string}.
company / role: the hiring company and the exact job title from the job description ("" if not stated).
${rules}`,
        },
        { role: "user", content: `CANDIDATE PROFILE:\n${candidateProfileText(profile)}\n\nTAILORED RESUME:\n${resumeText}\n\nJOB DESCRIPTION:\n${jobText}` },
      ],
    });
    const out = JSON.parse(res.choices[0]?.message?.content ?? "{}") as { company?: unknown; role?: unknown; coverLetter?: unknown };
    return {
      company: typeof out.company === "string" ? out.company.trim() : "",
      role: typeof out.role === "string" ? out.role.trim() : "",
      coverLetter: typeof out.coverLetter === "string" ? out.coverLetter.trim() : "",
      promptTokens: res.usage?.prompt_tokens ?? 0,
      completionTokens: res.usage?.completion_tokens ?? 0,
    };
  } catch (e) {
    console.error("cover letter request failed", e);
    return null;
  }
}

async function callModel(openai: Pick<ResolvedOpenAI, "client" | "model">, system: string, user: string) {
  try {
    const completion = await openai.client.chat.completions.create({
      model: openai.model,
      ...samplingFor(openai.model, 0.7),
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    });
    return completion;
  } catch (e) {
    const msg = e instanceof Error ? e.message : "OpenAI request failed";
    throw new HttpError(502, `OpenAI error: ${msg}`);
  }
}

/* ------------------------------------------------------------- ATS pass */

/** Generation must finish within the route's 60 s; the ATS revision only starts when this much time is left. */
const ATS_MIN_LEFT_MS = 22_000;
const GENERATION_BUDGET_MS = 57_000;

/**
 * ATS pass: scores the resume and cover letter with the same keyword match the Job match panel shows and, when the
 * resume is below `target` (or misses a required skill, or too few bullets have a number), asks the model for one
 * revision that works the missing keywords in. Titles, companies, dates and education never change. The revision is
 * kept only when it scores higher; any failure keeps the original.
 */
async function atsRevise(
  openai: Pick<ResolvedOpenAI, "client" | "model">,
  resume: ResumeContent,
  coverLetter: string,
  job: { text: string; title: string; company: string },
  target: number,
  timeoutMs: number
) {
  const before = scoreResume(resume, job.text, job.title);
  const letterBefore = scoreCoverLetter(coverLetter, job.text, job.company, job.title);
  const bullets = resume.experience.flatMap((e) => e.bullets);
  const quantified = bullets.length ? bullets.filter((b) => /\d/.test(b)).length / bullets.length : 1;
  const needs = before.score < target || before.missing.some((k) => k.required) || quantified < 0.5;
  const result = { resume, coverLetter, before: before.score, after: before.score, revised: false, promptTokens: 0, completionTokens: 0 };
  if (!needs || timeoutMs < 5000) return result;

  const required = before.missing.filter((k) => k.required).map((k) => k.term);
  const other = before.missing.filter((k) => !k.required).map((k) => k.term);
  const letterMissing = letterBefore.missing.map((k) => k.term);
  const draft = {
    titleLine: resume.titleLine ?? "",
    summary: resume.summary,
    skills: resume.skills,
    experience: resume.experience.map((e) => ({ title: e.title, company: e.company, bullets: e.bullets })),
    projects: (resume.projects ?? []).map((p) => ({ name: p.name, bullets: p.bullets })),
    coverLetter,
  };
  const system = `You revise a tailored resume and cover letter so they pass an applicant tracking system (ATS) keyword
screen for the job below, keeping the candidate's voice and every fact about employers, titles and dates.

Reply with the same JSON shape you are given: {"titleLine", "summary", "skills": [{"category", "items"}],
"experience": [{"title", "company", "bullets"}], "projects": [{"name", "bullets"}], "coverLetter"}.
Keep every experience entry in the same order with the same title and company, and the same number of bullets or more.

Make these changes:
- Every keyword listed under MISSING (REQUIRED) must appear in the skills, spelled exactly as listed (in the
  best-fitting category), and also in at least one experience bullet or the summary, worked into what that role
  actually did. Inside sentences, use normal capitalization ("system design", not "System design"); keep the exact
  spelling of product names (SQL, CI/CD, Docker).
- MISSING (OTHER) keywords are optional: add one only where the candidate's real work clearly supports it. A real
  person's resume never matches every line of a posting, so leaving several of them out is expected and fine.
- titleLine: keep the current one unless it is missing. It is the candidate's own headline (their real level and
  discipline plus a focus area of this job), never a copy of the posting's job title ("${job.title || "see the job description"}").
  The summary's first sentence ties the candidate to this role in the words of its job title (all but its level, which
  stays the candidate's own) and names the posting's most important skills.
${quantified < 0.6 ? "- At least 60% of the experience bullets show a concrete number (percent, time saved, scale, users, requests, cost).\n" : ""}- Cover letter: mention ${letterMissing.length ? letterMissing.slice(0, 6).join(", ") : "the posting's top skills"}${/\d/.test(coverLetter) ? "" : " and one concrete result with a number"}; keep its length, greeting, sign-off and its plain, conversational
  voice (contractions, everyday words): work each keyword into a real sentence about the candidate's work, never a list,
  and don't make it more formal.
- Plain text, no markdown, no long dashes. Do not stuff keywords into lists of buzzwords: each bullet stays one clear
  sentence about real work.

MISSING (REQUIRED): ${required.join(", ") || "none"}
MISSING (OTHER): ${other.join(", ") || "none"}
ALSO USE IF THEY FIT: ${before.softMissing.join(", ") || "none"}`;

  try {
    const res = await openai.client.chat.completions.create(
      {
        model: openai.model,
        ...samplingFor(openai.model, 0.4),
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: `JOB DESCRIPTION:\n${job.text.slice(0, 12000)}\n\nCURRENT DRAFT (JSON):\n${JSON.stringify(draft)}` },
        ],
      },
      { timeout: timeoutMs, maxRetries: 0 }
    );
    result.promptTokens = res.usage?.prompt_tokens ?? 0;
    result.completionTokens = res.usage?.completion_tokens ?? 0;
    const out = JSON.parse(res.choices[0]?.message?.content ?? "{}") as Partial<typeof draft>;
    const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((x) => cleanResume(x)).filter(Boolean) : []);

    const skills = (Array.isArray(out.skills) ? out.skills : [])
      .map((g) => ({ category: cleanResume(String(g?.category ?? "")), items: strs(g?.items) }))
      .filter((g) => g.items.length);
    const revised: ResumeContent = {
      ...resume,
      // The candidate's own headline stays unless the revision has a real one (not just the posting's title).
      titleLine:
        typeof out.titleLine === "string" && out.titleLine.trim() && !sameTitle(out.titleLine, job.title) ? cleanResume(out.titleLine) : resume.titleLine,
      summary: typeof out.summary === "string" && out.summary.trim() ? cleanResume(out.summary) : resume.summary,
      skills: skills.length ? skills : resume.skills,
      // Matched by position; titles, companies and dates stay the profile's.
      experience: resume.experience.map((e, i) => {
        const b = strs(out.experience?.[i]?.bullets);
        return b.length >= Math.min(e.bullets.length, 2) ? { ...e, bullets: b } : e;
      }),
      projects: (resume.projects ?? []).map((p, i) => {
        const b = strs(out.projects?.[i]?.bullets);
        return b.length ? { ...p, bullets: b.slice(0, 3) } : p;
      }),
    };
    // Required skills the model still left out go into the skills section, where an ATS looks for them first.
    const stillMissing = scoreResume(revised, job.text, job.title).missing.filter((k) => k.required).map((k) => k.term);
    if (stillMissing.length) {
      const last = revised.skills.at(-1) ?? { category: "", items: [] };
      revised.skills = [...revised.skills.slice(0, -1), { ...last, items: [...last.items, ...stillMissing] }];
    }
    const after = scoreResume(revised, job.text, job.title).score;
    if (after > before.score) Object.assign(result, { resume: revised, after, revised: true });

    const letter = typeof out.coverLetter === "string" ? out.coverLetter.trim() : "";
    if (letter && scoreCoverLetter(letter, job.text, job.company, job.title).score > letterBefore.score) {
      result.coverLetter = letter;
      result.revised = true;
    }
  } catch (e) {
    console.error("ATS revision failed; keeping the first draft", e);
  }
  return result;
}

/** Words that set a title's level; a tailored job title must keep exactly the original's. */
const LEVEL_WORDS = new Set(["junior", "jr", "associate", "senior", "sr", "lead", "staff", "principal", "distinguished", "head", "chief", "director", "vp", "manager", "architect", "founding", "intern"]);
const titleWords = (s: string) => s.toLowerCase().replace(/[^a-z0-9+#]+/g, " ").trim().split(" ").filter(Boolean);
const levelOf = (s: string) => [...new Set(titleWords(s).map((w) => (w === "sr" ? "senior" : w === "jr" ? "junior" : w)).filter((w) => LEVEL_WORDS.has(w)))].sort().join(",");

/**
 * The AI's job title for a role, tailored to the posting, when it is still the same job: same level words (never
 * promoted or demoted), the original's role noun kept ("Engineer" stays an engineer, "Analyst" an analyst), no company
 * name, short. Anything else falls back to the profile's title.
 */
export function tailoredJobTitle(original: string, proposed: string | undefined, company = "") {
  const t = cleanResume(unbold(proposed ?? "")).replace(/\s+/g, " ").trim();
  if (!original.trim()) return original;
  if (!t || t.length > 70 || titleWords(t).length > 9) return original;
  if (company && titleWords(company).length && titleWords(t).join(" ").includes(titleWords(company).join(" "))) return original;
  if (levelOf(t) !== levelOf(original)) return original;
  const base = titleWords(original.replace(/\s*[([].*$/, "")).filter((w) => !LEVEL_WORDS.has(w));
  const noun = base[base.length - 1];
  if (noun && !titleWords(t).some((w) => w === noun || w === `${noun}s`)) return original;
  return t;
}

/** Whether a headline is just the posting's job title again (letter case, punctuation and "(Remote)" aside). */
function sameTitle(headline: string | undefined, jobTitle: string) {
  const key = (s: string) => s.replace(/\s*[([].*$/, "").toLowerCase().replace(/[^a-z0-9+#]+/g, "");
  return !!headline && !!jobTitle && key(headline) === key(jobTitle);
}

/** At most this share of the posting's keywords stays in the resume: a 100% match reads as written by AI. */
const MAX_KEYWORD_COVERAGE = 0.85;

/**
 * Leaves a few optional job keywords out of the resume, so it covers about MAX_KEYWORD_COVERAGE of the posting
 * instead of all of it. Only keywords that are not required, are mentioned once in the posting, are not part of the
 * job title and appear only in the skills list can go (bullets and the summary are never edited). The ones the posting
 * weighs least go first, in random order among equals, so resumes don't all drop the same ones. A removal is kept
 * only when it takes out that one keyword and nothing else (removing "Lambda" must not also lose "AWS").
 */
export function trimKeywordCoverage(resume: ResumeContent, jd: string, jobTitle: string): ResumeContent {
  const { hard } = jobKeywords(jd);
  const covered = (r: ResumeContent) => {
    const text = resumeText(r);
    return new Set(hard.filter((k) => [k.term, ...(k.alts ?? [])].some((t) => mentionsKeyword(text, t))).map((k) => k.term));
  };
  let current = covered(resume);
  let extra = current.size - Math.ceil(hard.length * MAX_KEYWORD_COVERAGE);
  if (extra <= 0) return resume;

  const title = jobTitle.toLowerCase();
  const optional = hard
    .filter((k) => current.has(k.term) && !k.required && k.mentions < 2 && !title.includes(k.term.toLowerCase()))
    .map((k) => ({ k, tie: Math.random() }))
    .sort((a, b) => a.k.weight - b.k.weight || a.tie - b.tie)
    .map(({ k }) => k);

  let out = resume;
  for (const k of optional) {
    if (extra <= 0) break;
    const skills = out.skills
      .map((g) => ({ ...g, items: g.items.filter((item) => ![k.term, ...(k.alts ?? [])].some((t) => mentionsKeyword(item, t))) }))
      .filter((g) => g.items.length);
    const next = { ...out, skills };
    const after = covered(next);
    const lost = [...current].filter((t) => !after.has(t));
    if (lost.length !== 1 || lost[0] !== k.term) continue; // still mentioned elsewhere, or other keywords went with it
    out = next;
    current = after;
    extra--;
  }
  return out;
}

/**
 * Resume + cover letter for a job. The prompt (Settings, else DEFAULT_RESUME_PROMPT) is followed as written: the app
 * adds only the reply layout it parses, and takes job titles, companies, dates and education from the profile.
 * `atsTarget` (Settings → ATS target score; 0 = off): see atsRevise. `started`: when the request began.
 */
export async function generateApplication(
  openai: Pick<ResolvedOpenAI, "client" | "model">,
  profile: ProfileFields,
  job: { text: string; url?: string; title?: string; titleTrusted?: boolean; company?: string; location?: string },
  extraInstructions = "",
  promptTemplate = "",
  atsTarget = 0,
  /** When the request began (scraping included), so the 60 s budget counts the time before generation too. */
  started = Date.now()
): Promise<GenerationResult> {
  const template = promptTemplate.trim() || DEFAULT_RESUME_PROMPT;
  // The title, company and location the scraper read from the page go on top of the description: many postings
  // (Ashby, Greenhouse…) show them only in the page header, so the text alone leaves the AI guessing the role.
  // A browser tab title ("Job available - immediate employment - Developer - Acme - Acme") is only a hint.
  const scrapedTitle = (job.title || "").trim();
  const header = [
    scrapedTitle &&
      (job.titleTrusted ? `JOB TITLE: ${scrapedTitle}` : `PAGE TITLE (from the browser tab; may include the company or other words): ${scrapedTitle}`),
    job.company?.trim() && `COMPANY: ${job.company.trim()}`,
    job.location?.trim() && `LOCATION: ${job.location.trim()}`,
  ].filter(Boolean);
  const aiJob = header.length ? { ...job, text: `${header.join("\n")}\n\n${job.text}` } : job;
  const filled = fillPrompt(template, profile, aiJob);
  const system =
    withOutputContract(filled, profile.fullName) +
    (extraInstructions ? `\n\nAdditional instructions from the administrator:\n${extraInstructions}` : "");
  // The job goes inside the prompt when it has the job placeholders, else in this message.
  const user = JOB_PLACEHOLDERS.some((ph) => template.includes(ph))
    ? "Write the resume and cover letter for the job description given above, following every instruction and the required output layout."
    : `JOB DESCRIPTION LINK: ${job.url || "(not provided; pasted by the user)"}\n\nJOB DESCRIPTION CONTENT:\n${aiJob.text}`;

  let completion = await callModel(openai, system, user);
  let parsed = parseResumeGPT(completion.choices[0]?.message?.content ?? "");
  let promptTokens = completion.usage?.prompt_tokens ?? 0;
  let completionTokens = completion.usage?.completion_tokens ?? 0;

  // One retry if the resume structure is missing (a missing cover letter is written separately below).
  const broken = (p: Parsed) => !p.summary || !p.experience.some((e) => e.bullets.length);
  if (broken(parsed)) {
    completion = await callModel(
      openai,
      system,
      `${user}\n\nIMPORTANT: Follow the required output layout exactly: COMPANY/ROLE/HEADLINE lines, every resume section title on its own line starting with "# " (a summary section and an experience section with "• " bullets are required), then "---" and "COVER LETTER".`
    );
    const second = parseResumeGPT(completion.choices[0]?.message?.content ?? "");
    promptTokens += completion.usage?.prompt_tokens ?? 0;
    completionTokens += completion.usage?.completion_tokens ?? 0;
    if (!broken(second) || (second.summary && !parsed.summary)) parsed = second;
  }
  if (!parsed.summary && !parsed.experience.length) throw new HttpError(502, "The AI response could not be read. Please try again.");
  // A title from the job board or the posting's job data beats the AI's reading of the text (it once turned "Research
  // Engineer - RL Infrastructure" into "AI/ML Systems Engineer"). A tab title doesn't: the AI's ROLE wins, and the tab
  // title is only a fallback. Either way the company name and filler are taken out. The result names the application.
  const role = tidyJobTitle((job.titleTrusted && scrapedTitle) || parsed.role || scrapedTitle, parsed.company || job.company || "");
  if (role) parsed.role = role;
  // The headline under the name is the AI's own (see HEADLINE in the output rules); one that just repeats the posting's
  // title gives way to the profile's professional title.
  if (sameTitle(parsed.headline, role)) parsed.headline = "";

  // Match parsed experience to profile roles (by company name, then by order); companies and dates come from the
  // profile exactly, the title is the AI's tailored one when it is still the same job (tailoredJobTitle).
  const used = new Set<number>();
  const experience: ResumeExperience[] = profile.experience.map((e, i) => {
    let idx = parsed.experience.findIndex((x, j) => !used.has(j) && norm(x.companyLine).includes(norm(e.company)));
    if (idx < 0 && !used.has(i) && parsed.experience[i]) idx = i;
    if (idx >= 0) used.add(idx);
    const bullets = (idx >= 0 ? parsed.experience[idx].bullets : []).map((b) => cleanResume(b)).filter(Boolean);
    return {
      company: e.company,
      title: tailoredJobTitle(e.title || "", idx >= 0 ? parsed.experience[idx].title : "", e.company),
      location: e.location || "",
      startDate: e.startDate || "",
      endDate: e.current ? "" : e.endDate || "",
      bullets: bullets.length ? bullets : (e.description || "").split("\n").map((l) => cleanResume(stripBullet(l))).filter(Boolean),
    };
  });

  let resume: ResumeContent = {
    fullName: profile.fullName,
    headline: RESUME_HEADLINE,
    // The target headline from the reply (HEADLINE line) is shown under the name; otherwise the profile's title.
    ...(parsed.headline
      ? { titleLine: cleanResume(parsed.headline) }
      : profile.professionalTitle?.trim()
        ? { titleLine: profile.professionalTitle.trim() }
        : {}),
    contact: {
      email: profile.email || "",
      phone: profile.phone || "",
      linkedin: profile.linkedin || "",
      location: profile.location || [profile.city, profile.state].filter(Boolean).join(", "),
      website: "", // the prompt forbids portfolio/website links
      github: "",
    },
    summary: cleanResume(parsed.summary || profile.summary || ""),
    skills:
      parsed.skillGroups.length > 1
        ? parsed.skillGroups.map((g) => ({ category: cleanResume(g.category), items: g.items.map((x) => cleanResume(x)).filter(Boolean) }))
        : [{ category: "", items: (parsed.skills.length ? parsed.skills : profile.skills).map((x) => cleanResume(x)).filter(Boolean) }],
    experience,
    projects: parsed.projects
      .slice(0, 4)
      .map((p) => ({
        name: cleanResume(p.name),
        description: cleanResume(p.description ?? ""),
        bullets: p.bullets.map((b) => cleanResume(b)).filter(Boolean).slice(0, 3),
      }))
      .filter((p) => p.name && (p.bullets.length || p.description)),
    education: profile.education.map((e) => ({
      university: e.university,
      degree: e.degree || "",
      field: e.field || "",
      startDate: e.startDate || "",
      endDate: e.endDate || "",
    })),
    certifications: [...new Set((profile.certifications ?? []).map((c) => c.trim()).filter(Boolean))],
  };

  // The reply had no cover letter: write it with a dedicated request.
  if (!parsed.coverLetter.trim()) {
    const letter = await writeCoverLetter(openai, profile, resume, aiJob.text, extraInstructions, filled);
    if (letter) {
      parsed.coverLetter = letter.coverLetter;
      if (!parsed.company) parsed.company = letter.company;
      if (!parsed.role) parsed.role = letter.role;
      promptTokens += letter.promptTokens;
      completionTokens += letter.completionTokens;
    }
  }

  let ats: GenerationResult["ats"];
  if (atsTarget > 0) {
    const left = GENERATION_BUDGET_MS - (Date.now() - started);
    const pass = await atsRevise(
      openai,
      resume,
      parsed.coverLetter,
      { text: job.text, title: parsed.role || job.title || "", company: parsed.company || job.company || "" },
      atsTarget,
      left >= ATS_MIN_LEFT_MS ? left - 2000 : 0
    );
    resume = pass.resume;
    parsed.coverLetter = pass.coverLetter;
    promptTokens += pass.promptTokens;
    completionTokens += pass.completionTokens;
    ats = { before: pass.before, after: pass.after, revised: pass.revised };
  }

  const title = parsed.role || job.title || "";
  resume = trimKeywordCoverage(resume, job.text, title);
  if (ats) ats.after = scoreResume(resume, job.text, title).score;

  const letter = cleanLetter(letterParagraphBreaks(parsed.coverLetter))
    // "Dear Hiring Manager" → "Dear Hiring Manager," (traditional business letter)
    .replace(/^(Dear [^\n,:]+?)\s*[:]?\s*$/m, "$1,")
    // keep the sign-off and the name together on consecutive lines
    .replace(/\n\s*\n(Sincerely|Best regards|Kind regards|Regards),?\s*\n\s*\n([^\n]+)\s*$/i, "\n\n$1,\n$2");
  const coverLetter = letter && !/sincerely/i.test(letter) ? `${letter}\n\nSincerely,\n${profile.fullName}` : letter;

  return {
    company: parsed.company || job.company || "",
    jobTitle: parsed.role || job.title || "",
    jobLocation: job.location || "",
    jobDescription: job.text,
    resume,
    coverLetter,
    usage: { model: openai.model, promptTokens, completionTokens },
    ...(ats ? { ats } : {}),
  };
}
