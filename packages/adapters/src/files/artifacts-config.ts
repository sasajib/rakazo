/** Fork (FORK.md 1.47): every switch of auto-attach, the file links and the preview service. */
type Env = Record<string, string | undefined>;

function int(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function float(value: string | undefined, fallback: number): number {
  const parsed = Number.parseFloat(value ?? "");
  return Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : fallback;
}

const off = (value: string | undefined) => /^(0|false|off|no)$/i.test(value?.trim() ?? "");
const MIB = 1024 * 1024;

export interface ArtifactsConfig {
  autoAttach: boolean;
  /** Files one reply gets at most. */
  maxFiles: number;
  /** A produced file up to this size is copied into artifact storage; a larger one is linked. */
  maxStoredBytes: number;
  /** The wait before the one second look for a file that is not there yet. */
  retryMs: number;
  judge: boolean;
  judgeTimeoutMs: number;
  judgeMinConfidence: number;
  /** Bytes read from a computer per step when a file is streamed. */
  chunkBytes: number;
  /** The largest file a link serves at all. */
  maxLinkedBytes: number;
  linkTtlSeconds: number;
  linkSecret: string | undefined;
  previewOrigin: string | undefined;
  converterUrl: string | undefined;
  converterTimeoutMs: number;
  /** A file over this size is not rendered or converted, only played or downloaded. */
  maxPreviewBytes: number;
}

export function artifactsConfig(env: Env = process.env): ArtifactsConfig {
  return {
    autoAttach: !off(env.ARTIFACT_AUTO_ATTACH),
    maxFiles: int(env.ARTIFACT_AUTO_ATTACH_MAX_FILES, 6, 1, 20),
    maxStoredBytes: int(env.ARTIFACT_AUTO_ATTACH_MAX_MB, 25, 1, 200) * MIB,
    retryMs: int(env.ARTIFACT_AUTO_ATTACH_RETRY_MS, 1_500, 0, 30_000),
    judge: !off(env.ARTIFACT_JUDGE),
    // The check runs after the reply is already with the person, so it can wait for a slow answer.
    judgeTimeoutMs: int(env.ARTIFACT_JUDGE_TIMEOUT_MS, 12_000, 500, 60_000),
    judgeMinConfidence: float(env.ARTIFACT_JUDGE_MIN_CONFIDENCE, 0.6),
    chunkBytes: int(env.ARTIFACT_STREAM_CHUNK_KB, 1_024, 64, 4_096) * 1024,
    maxLinkedBytes: int(env.ARTIFACT_LINK_MAX_MB, 2_047, 1, 2_047) * MIB,
    linkTtlSeconds: int(env.ARTIFACT_LINK_TTL_SECONDS, 900, 30, 7 * 24 * 3600),
    linkSecret: env.ARTIFACT_LINK_SECRET?.trim() || undefined,
    previewOrigin: env.ARTIFACT_PREVIEW_ORIGIN?.trim().replace(/\/+$/, "") || undefined,
    converterUrl: env.ARTIFACT_CONVERTER_URL?.trim().replace(/\/+$/, "") || undefined,
    converterTimeoutMs: int(env.ARTIFACT_CONVERTER_TIMEOUT_MS, 60_000, 1_000, 600_000),
    maxPreviewBytes: int(env.ARTIFACT_PREVIEW_MAX_MB, 20, 1, 200) * MIB,
  };
}
