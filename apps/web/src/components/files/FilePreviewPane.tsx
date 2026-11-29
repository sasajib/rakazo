import { Trans, useLingui } from "@lingui/react/macro";
import type { FileLinks } from "@rakazo/contracts";
import { Dialog, DialogContent, DialogTitle, Spinner } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Download, MessageSquare, X } from "lucide-react";
import { Link } from "react-router-dom";
import { useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";

/**
 * Fork (FORK.md 1.47): the server's preview of one file, in a frame.
 *
 * The frame is sandboxed without `allow-same-origin`, so whatever the file contains runs with an
 * origin of its own: no cookie, no storage and no reach into this page. The server sends the same
 * restriction as a header, so the page is as closed when opened outside this frame. The link in
 * `src` is signed and expires; this page never sends a path.
 */
export function ServerPreviewFrame({ links, title }: { links: FileLinks; title: string }) {
  return (
    <iframe
      title={title}
      src={links.viewUrl}
      sandbox="allow-scripts allow-downloads allow-popups"
      referrerPolicy="no-referrer"
      className="h-full w-full border-0 bg-background"
    />
  );
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

const ACTION =
  "inline-flex h-9 items-center gap-1.5 rounded-md px-2.5 text-body-sm text-muted-foreground hover:bg-accent hover:text-foreground";

export function FilePreviewPane({
  name,
  detail,
  links,
  chatHref,
  onClose,
}: {
  name: string;
  /** Size, agent, where it sits: one short line under the name. */
  detail?: string;
  links: FileLinks | null;
  /** The chat that carries the file, when there is one. */
  chatHref?: string;
  onClose?: () => void;
}) {
  const { t } = useLingui();
  return (
    <section aria-label={t`Preview of ${name}`} className="flex h-full min-w-0 flex-1 flex-col">
      <header className="flex min-h-13 shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-body font-medium">{name}</div>
          {detail ? (
            <div className="truncate text-body-sm text-muted-foreground">{detail}</div>
          ) : null}
        </div>
        {chatHref ? (
          <Link to={chatHref} className={ACTION} aria-label={t`Open the chat`}>
            <MessageSquare size={17} strokeWidth={1.8} />
            <span className="hidden sm:inline">
              <Trans>Chat</Trans>
            </span>
          </Link>
        ) : null}
        {links ? (
          <a
            href={links.downloadUrl}
            download={name}
            className={ACTION}
            aria-label={t`Download ${name}`}
          >
            <Download size={17} strokeWidth={1.8} />
            <span className="hidden sm:inline">
              <Trans>Download</Trans>
            </span>
          </a>
        ) : null}
        {onClose ? (
          <button type="button" onClick={onClose} className={ACTION} aria-label={t`Close preview`}>
            <X size={18} strokeWidth={1.8} />
          </button>
        ) : null}
      </header>
      <div className="min-h-0 flex-1">
        {links ? (
          <ServerPreviewFrame links={links} title={name} />
        ) : (
          <div className="grid h-full place-items-center">
            <Spinner />
          </div>
        )}
      </div>
    </section>
  );
}

/** The preview of one artifact by id, loading its signed links. */
export function ArtifactPreview({
  artifactId,
  name,
  onClose,
  showChat,
}: {
  artifactId: string;
  name: string;
  onClose?: () => void;
  showChat?: boolean;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  // Links expire, so they are fetched when the preview opens and never kept.
  const opened = useQuery({
    ...queries.files.get.queryOptions({ input: { fileId: artifactId } }),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  if (opened.error) {
    return (
      <div className="grid h-full place-items-center p-6 text-center text-body text-muted-foreground">
        <div>
          <p role="alert">{errorText(opened.error, t`Could not open ${name}.`)}</p>
          {onClose ? (
            <button type="button" className={`${ACTION} mt-3`} onClick={onClose}>
              <Trans>Close</Trans>
            </button>
          ) : null}
        </div>
      </div>
    );
  }
  const file = opened.data?.file;
  return (
    <FilePreviewPane
      name={file?.name ?? name}
      detail={file ? formatFileSize(file.size) : undefined}
      links={opened.data?.links ?? null}
      chatHref={showChat && file?.botId && !file.groupId ? `/app/${file.botId}` : undefined}
      onClose={onClose}
    />
  );
}

/** A chat chip's preview: the same pane as the Files page, in a dialog. */
export function ArtifactPreviewDialog({
  artifactId,
  name,
  open,
  onOpenChange,
}: {
  artifactId: string;
  name: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="flex h-[min(92dvh,960px)] w-[min(1040px,96vw)] flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
      >
        <DialogTitle className="sr-only">{name}</DialogTitle>
        {open ? (
          <ArtifactPreview
            artifactId={artifactId}
            name={name}
            onClose={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
