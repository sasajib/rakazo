/**
 * Fork (FORK.md 1.47): the files a run produced or named, as pure rules.
 *
 * Nothing here reads what a message MEANS. It finds strings shaped like file paths, and refuses
 * names shaped like credentials. Which of the found files is a deliverable is the judge's call
 * (`DELIVERABLE_JUDGE_INSTRUCTIONS`), with `safeDefaultDeliverables` when the judge cannot answer.
 */

/** Extensions a bare word (no slash) must carry to be read as a file name. */
const KNOWN_FILE_EXTENSIONS = new Set(
  (
    "md markdown txt text rtf pdf doc docx odt xls xlsx ods csv tsv ppt pptx odp key pages numbers " +
    "png jpg jpeg gif webp svg heic heif bmp tif tiff ico avif psd ai eps fig sketch " +
    "mp4 mov m4v webm mkv avi 3gp mp3 wav ogg m4a flac aac opus srt vtt " +
    "html htm css js mjs cjs ts tsx jsx json jsonl yaml yml toml xml ini conf cfg env log " +
    "py rb go rs java kt swift c h cpp hpp cs php sh bash zsh ps1 sql lua r ipynb " +
    "zip tar gz tgz bz2 xz rar 7z apk aab ipa dmg exe msi deb rpm iso " +
    "epub mobi ttf otf woff woff2 db sqlite pem crt p12 pfx jks ppk gpg asc lock map"
  ).split(" "),
);

/** How many distinct paths one text may yield; a longer list is cut, in order of appearance. */
export const PATHS_PER_TEXT = 40;

const TRAILING = /[.,;:!?)\]}>'"*`]+$/;
const LEADING = /^[([{<'"*`]+/;

function clean(token: string): string {
  let value = token.trim();
  for (let i = 0; i < 4; i += 1) {
    const next = value.replace(LEADING, "").replace(TRAILING, "");
    if (next === value) break;
    value = next;
  }
  return value;
}

function extensionOf(name: string): string {
  const base = name.split("/").pop() ?? name;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** Whether a cleaned token is shaped like a file path (a folder is not: it has no file name). */
function fileShaped(token: string): boolean {
  if (!token || token.length > 400) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token) || /^(www\.|mailto:|data:)/i.test(token)) return false;
  if (token.includes("@") && !token.includes("/")) return false;
  if (/[<>|"*?]/.test(token) || token.includes(String.fromCharCode(0))) return false;
  if (token.includes("\\\\")) return false;
  if (token.endsWith("/")) return false;
  const base = token.split("/").pop() ?? "";
  if (!base || base === "." || base === "..") return false;
  const extension = extensionOf(token);
  const hasSlash = token.includes("/");
  if (!extension) return false;
  if (!/^[a-z0-9]{1,10}$/i.test(extension)) return false;
  // "v1.2", "3.5": a number is not a file. "Node.js" passes and is dropped when it does not exist.
  if (/^\d+$/.test(extension) && !hasSlash) return false;
  if (!hasSlash) return KNOWN_FILE_EXTENSIONS.has(extension);
  // A dotfile such as ".env" has no extension by `extensionOf`, so it is found by its slash form
  // or its backticks below; either way the deny rule sees it.
  return true;
}

/**
 * Every string in `text` shaped like a file path, in order, without duplicates. Deterministic:
 * code spans and link targets first (they may hold spaces), then bare words. URLs are skipped.
 */
export function extractFilePaths(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const token = clean(raw);
    if (found.length >= PATHS_PER_TEXT || seen.has(token)) return;
    if (!fileShaped(token) && !dotfileShaped(token)) return;
    seen.add(token);
    found.push(token);
  };
  for (const match of text.matchAll(/`([^`\n]{1,400})`/g)) add(match[1] ?? "");
  for (const match of text.matchAll(/\]\(([^)\s]{1,400})\)/g)) add(match[1] ?? "");
  const withoutCode = text
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ")
    .replace(/\bwww\.\S+/gi, " ");
  for (const match of withoutCode.matchAll(/(?:~\/|\.{1,2}\/|\/)?[\w@.+-]+(?:\/[\w@.+-]+)*/g)) {
    add(match[0]);
  }
  return found;
}

/** ".env", "folder/.npmrc": a dotfile named with a slash or alone in a code span. */
function dotfileShaped(token: string): boolean {
  if (token.length > 400 || /\s/.test(token) || /^[a-z][a-z0-9+.-]*:\/\//i.test(token))
    return false;
  const base = token.split("/").pop() ?? "";
  return /^\.[a-z][\w.-]{1,40}$/i.test(base) && !token.endsWith("/");
}

/**
 * THE DENY RULE (runs before the judge, and before any byte is read). A file is never attached
 * by the platform when any of these holds; the judge is not asked about it:
 *  1. it sits under a folder that holds credentials: `.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker`,
 *     `.azure`, `.gcloud`, `gcloud`, `.password-store`, `.vault`, `secrets`, `.secrets`,
 *     `credentials`, `.credentials`, `keys`, `.keys`;
 *  2. its name is an environment file: `.env`, `.env.<anything>`, `<anything>.env`, `.envrc`;
 *  3. its extension is a key or key-store type: pem, key, p12, pfx, jks, keystore, kdbx, ppk,
 *     gpg, pgp, asc, age, der, p8, ovpn, keychain;
 *  4. its name is a known credential file: `id_rsa`/`id_dsa`/`id_ecdsa`/`id_ed25519` (any `id_*`
 *     not ending `.pub`), `.npmrc`, `.netrc`, `.pgpass`, `.htpasswd`, `.git-credentials`,
 *     `.pypirc`, `kubeconfig`, `authorized_keys`, `wallet.dat`, `shadow`, `cookies.txt|json|sqlite`,
 *     `storageState.json`, `service-account*.json`, `client_secret*.json`;
 *  5. a word of its name (split at `.`, `_`, `-`, space, or a lower-to-upper case change) is one
 *     of: secret(s), credential(s), cred(s), password(s), passwd, pwd, token(s), apikey(s),
 *     privatekey, private+key, api+key, access+key, auth (only as the whole stem), cookie(s),
 *     session+key, keyfile, htpasswd, vault+key, seed+phrase, mnemonic.
 * `secretLookingContent` adds a look at the first bytes of a text file (rule 6).
 */
const SECRET_FOLDERS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".azure",
  ".gcloud",
  "gcloud",
  ".password-store",
  ".vault",
  "secrets",
  ".secrets",
  "credentials",
  ".credentials",
  "keys",
  ".keys",
]);
const SECRET_EXTENSIONS = new Set(
  "pem key p12 pfx jks keystore kdbx ppk gpg pgp asc age der p8 ovpn keychain".split(" "),
);
const SECRET_NAMES = new Set([
  ".npmrc",
  ".netrc",
  ".pgpass",
  ".htpasswd",
  ".git-credentials",
  ".pypirc",
  ".envrc",
  "kubeconfig",
  "authorized_keys",
  "wallet.dat",
  "shadow",
  "cookies.txt",
  "cookies.json",
  "cookies.sqlite",
  "storagestate.json",
]);
const SECRET_WORDS = new Set(
  (
    "secret secrets credential credentials cred creds password passwords passwd pwd token tokens " +
    "apikey apikeys privatekey cookie cookies keyfile htpasswd mnemonic"
  ).split(" "),
);
const SECRET_WORD_PAIRS = new Set([
  "private key",
  "api key",
  "api keys",
  "access key",
  "access keys",
  "session key",
  "vault key",
  "seed phrase",
  "service account",
  "client secret",
]);

export type SecretDenyReason =
  | "secret_folder"
  | "env_file"
  | "key_extension"
  | "credential_file"
  | "credential_word";

function nameWords(base: string): string[] {
  return base
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Why the deny rule refuses this path, or undefined when it does not. */
export function secretLookingPath(filePath: string): SecretDenyReason | undefined {
  const segments = filePath.replace(/\\/g, "/").split("/").filter(Boolean);
  const base = segments.pop() ?? "";
  const lower = base.toLowerCase();
  if (segments.some((segment) => SECRET_FOLDERS.has(segment.toLowerCase()))) return "secret_folder";
  if (lower === ".env" || lower.startsWith(".env.") || lower.endsWith(".env")) return "env_file";
  if (SECRET_EXTENSIONS.has(extensionOf(lower))) return "key_extension";
  if (SECRET_NAMES.has(lower)) return "credential_file";
  if (/^id_[a-z0-9]+$/.test(lower)) return "credential_file";
  const words = nameWords(base);
  if (words.some((word) => SECRET_WORDS.has(word))) return "credential_word";
  for (let i = 0; i + 1 < words.length; i += 1) {
    if (SECRET_WORD_PAIRS.has(`${words[i]} ${words[i + 1]}`)) return "credential_word";
  }
  const stem = lower.includes(".") ? lower.slice(0, lower.lastIndexOf(".")) : lower;
  if (stem === "auth") return "credential_word";
  return undefined;
}

const SECRET_CONTENT = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{20,}\b/,
  /\bsk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{24,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}/,
  /"private_key"\s*:\s*"/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s:/@]{6,}@/i,
];

/**
 * Rule 6 of the deny rule: the first bytes of a file hold a private key, a provider key in its
 * known shape, a signed token, or a URL carrying a password. Binary content never matches.
 */
export function secretLookingContent(bytes: Uint8Array): boolean {
  const head = bytes.subarray(0, 64 * 1024);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(head);
  } catch {
    try {
      // The cut may have split a character; a binary file fails again.
      text = new TextDecoder("utf-8", { fatal: true }).decode(head.subarray(0, head.length - 3));
    } catch {
      return false;
    }
  }
  return SECRET_CONTENT.some((pattern) => pattern.test(text));
}

/** Folders whose contents are never a deliverable: installed packages, version control, caches. */
const NEVER_DELIVERABLE_FOLDERS = new Set([
  "node_modules",
  ".git",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".pnpm-store",
  ".next",
  ".turbo",
  "site-packages",
]);

export function insideDependencyFolder(filePath: string): boolean {
  const segments = filePath.replace(/\\/g, "/").split("/");
  segments.pop();
  return segments.some((segment) => NEVER_DELIVERABLE_FOLDERS.has(segment));
}

export interface ProducedFileCandidate {
  /** The path as the run wrote or named it. */
  path: string;
  size: number;
  namedInReply: boolean;
  writtenByRun: boolean;
}

export const DELIVERABLE_JUDGE_INSTRUCTIONS = [
  "You decide which files an AI agent should hand to the person it works for, as attachments to its reply.",
  "Input JSON: `reply` (the agent's final message, possibly cut), and `files`: a numbered list with",
  "`path`, `size_kb`, `named_in_reply` (the reply mentions it) and `written_by_run` (the agent created",
  "or changed it while doing this work).",
  "A DELIVERABLE is a finished result the person would open: a report, document, article, design, image,",
  "logo, video, audio, spreadsheet, slide deck, web page to look at, export, archive made for them.",
  "NOT a deliverable: scratch and temporary files, logs, caches, lock files, build output and intermediate",
  "steps, test fixtures, raw downloads, configuration, and source code or scripts the agent wrote only to",
  "produce something else. Source code IS a deliverable only when the code itself is what the person",
  "asked for and the reply presents it as the result.",
  "A file the reply only mentions in passing (where something was read from, what was checked, an input)",
  "is not a deliverable. A file the reply presents as the result is one even if it was made earlier.",
  "When several versions of the same thing exist, pick the one the reply presents as final.",
  'Answer with JSON only: {"deliverables": [numbers], "confidence": 0.0-1.0}. An empty list is a valid answer.',
].join("\n");

/** What the judge is shown: the reply's end matters most, so a long reply keeps head and tail. */
export function deliverableJudgePayload(reply: string, files: ProducedFileCandidate[]): string {
  const text = reply.trim();
  const cut = text.length > 6_000 ? `${text.slice(0, 2_000)}\n[...]\n${text.slice(-4_000)}` : text;
  return JSON.stringify({
    reply: cut,
    files: files.map((file, index) => ({
      n: index + 1,
      path: file.path,
      size_kb: Math.max(1, Math.round(file.size / 1024)),
      named_in_reply: file.namedInReply,
      written_by_run: file.writtenByRun,
    })),
  });
}

/**
 * The safe default when the judge is off, late, failing or unsure: the files the reply itself
 * names, in the order named. A file the run only wrote is left on the computer (the Files
 * browser still shows it); nothing the reply did not point at is pushed to the person.
 */
export function safeDefaultDeliverables<T extends ProducedFileCandidate>(files: T[]): T[] {
  return files.filter((file) => file.namedInReply);
}

/** The judge's answer applied to the candidates; undefined when the answer cannot be used. */
export function judgedDeliverables<T extends ProducedFileCandidate>(
  files: T[],
  answer: { deliverables: number[]; confidence?: number } | undefined,
  minConfidence: number,
): T[] | undefined {
  if (!answer) return undefined;
  if (typeof answer.confidence === "number" && answer.confidence < minConfidence) return undefined;
  const picked = new Set(answer.deliverables.filter((n) => Number.isInteger(n)));
  if ([...picked].some((n) => n < 1 || n > files.length)) return undefined;
  return files.filter((_, index) => picked.has(index + 1));
}

/** Count and size caps, in order; what does not fit is returned apart so it can be linked. */
export function capDeliverables<T extends { size: number }>(
  files: T[],
  caps: { maxFiles: number; maxStoredBytes: number },
): { stored: T[]; linked: T[]; overCount: T[] } {
  const within = files.slice(0, caps.maxFiles);
  return {
    stored: within.filter((file) => file.size <= caps.maxStoredBytes),
    linked: within.filter((file) => file.size > caps.maxStoredBytes),
    overCount: files.slice(caps.maxFiles),
  };
}
