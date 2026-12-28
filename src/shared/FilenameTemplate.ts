import type { RecordingMetadata } from '../types';

export const TEMPLATE_VARIABLES = ['host', 'title', 'date', 'time', 'timestamp'] as const;
type TemplateVar = (typeof TEMPLATE_VARIABLES)[number];

const FILESYSTEM_INVALID = /[/\\:*?"<>|\p{Cc}]/gu;
// The downloads API refuses these: format characters, halves of a cut emoji...
const INVISIBLE = /[\p{Cf}\p{Cs}]/gu;
// ...and names Windows reserves for devices, with or without an extension.
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|clock\$|com\d|lpt\d)(?=\.|$)/i;
// Firefox on Windows fails above about 254 characters for the whole path.
const MAX_BASENAME_LEN = 150;

function pad2(n: number): string {
  return n.toString().padStart(2, '0');
}

function formatDate(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}-${pad2(d.getMinutes())}-${pad2(d.getSeconds())}`;
}

function sanitize(s: string): string {
  return s.replace(FILESYSTEM_INVALID, '_').replace(/\p{Z}/gu, ' ').replace(INVISIBLE, '').trim();
}

const RESOLVERS: Record<TemplateVar, (m: RecordingMetadata) => string> = {
  host: (m) => m.sourceHost,
  title: (m) => m.sourceTitle,
  date: (m) => formatDate(m.startedAt),
  time: (m) => formatTime(m.startedAt),
  timestamp: (m) => String(m.startedAt),
};

/**
 * Renders a filename from a template like "{host}_{date}_{time}" using the
 * recording's metadata. Each variable value is sanitized for filesystem
 * safety, the full basename is truncated to 150 chars, and the given export
 * extension is appended. Returns "recording.<ext>" as a fallback if
 * substitution produces an empty string.
 */
export function applyTemplate(
  template: string,
  meta: RecordingMetadata,
  extension: string,
): string {
  // Fresh regex per call — avoids /g lastIndex statefulness pitfalls
  const pattern = /\{(host|title|date|time|timestamp)\}/g;
  const body = template.replace(pattern, (_, varName: string) => {
    const fn = RESOLVERS[varName as TemplateVar];
    return sanitize(fn(meta));
  });
  const sanitized = sanitize(body.slice(0, MAX_BASENAME_LEN))
    .replace(/^\.+|[. ]+$/g, '')
    .replace(WINDOWS_RESERVED, '_$&');
  return `${sanitized || 'recording'}.${extension}`;
}

export function validateSubfolder(subfolder: string): { ok: boolean; error?: string } {
  const folder = subfolder.trim();
  if (!folder) return { ok: true };
  if (
    folder.split('/').some((part) => !part || part.startsWith('.') || /[. ]$/.test(part)) ||
    /[\\:*?"<>|]/.test(folder) ||
    [...folder].some((char) => char.charCodeAt(0) < 32)
  ) {
    return {
      ok: false,
      error:
        'Use a relative folder such as Samples/Radio, without empty or dot-prefixed segments or invalid filename characters.',
    };
  }
  return { ok: true };
}

/** One path policy shared by the settings preview and downloads. */
export function buildDownloadPath(
  template: string,
  meta: RecordingMetadata,
  extension: string,
  subfolder: string,
): string {
  const validation = validateSubfolder(subfolder);
  if (!validation.ok) throw new Error(validation.error);
  const filename = applyTemplate(template, meta, extension);
  const folder = subfolder.trim();
  return folder ? `${folder}/${filename}` : filename;
}

export function validateTemplate(template: string): { ok: boolean; error?: string } {
  if (!template.trim()) {
    return { ok: false, error: 'Template cannot be empty' };
  }
  if (!/\{(host|title|date|time|timestamp)\}/.test(template)) {
    return {
      ok: false,
      error: 'Template must contain at least one variable like {host} or {date}',
    };
  }
  return { ok: true };
}
