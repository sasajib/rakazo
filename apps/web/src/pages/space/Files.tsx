import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot, FileTypeClass, FolderEntry, LibraryFile } from "@rakazo/contracts";
import { FILE_TYPE_CLASSES } from "@rakazo/contracts";
import { Button, Spinner } from "@rakazo/ui-web";
import { skipToken, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  ChevronRight,
  File as FileIcon,
  FileSpreadsheet,
  FileText,
  Film,
  Folder,
  ImageIcon,
  Lock,
  Music,
} from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  ArtifactPreview,
  FilePreviewPane,
  formatFileSize,
} from "../../components/files/FilePreviewPane";
import { takeInitialBootstrap } from "../../lib/bootstrap";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";

/**
 * Fork (FORK.md 1.47): Files. Everything agents produced for the person in one list (Library),
 * and each agent's own folder and the shared folder as they are on its computer (Folders).
 * Read-only: list, preview, download.
 */
type Tab = "library" | "folders";
type DateRange = "all" | "today" | "week" | "month";
type FolderRoot = "home" | "shared";
type FolderFile = { botId: string; root: FolderRoot; path: string; name: string };

const NO_BOTS: Bot[] = [];
const PAGE_SIZE = 50;
const FIELD =
  "h-9 min-w-0 rounded-md border border-border bg-background px-2 text-body-sm text-foreground";

function rangeStart(range: DateRange, now: Date): string | undefined {
  if (range === "all") return undefined;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (range === "week") start.setDate(start.getDate() - 6);
  if (range === "month") start.setDate(start.getDate() - 29);
  return start.toISOString();
}

function TypeIcon({ typeClass, dir }: { typeClass: string; dir?: boolean }) {
  const props = { size: 19, strokeWidth: 1.7 } as const;
  if (dir) return <Folder {...props} />;
  if (typeClass === "image") return <ImageIcon {...props} />;
  if (typeClass === "video") return <Film {...props} />;
  if (typeClass === "audio") return <Music {...props} />;
  if (typeClass === "spreadsheet") return <FileSpreadsheet {...props} />;
  if (typeClass === "document" || typeClass === "presentation") return <FileText {...props} />;
  return <FileIcon {...props} />;
}

function Row({
  icon,
  title,
  detail,
  selected,
  disabled,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  detail: string;
  selected?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        disabled={disabled}
        aria-current={selected ? "true" : undefined}
        onClick={onClick}
        className={`flex w-full items-center gap-3 px-4 py-2.5 text-start hover:bg-accent disabled:opacity-55 ${selected ? "bg-accent" : ""}`}
      >
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body font-medium">{title}</span>
          <span className="block truncate text-body-sm text-muted-foreground">{detail}</span>
        </span>
      </button>
    </li>
  );
}

export function FilesPage() {
  const { fileId } = useParams<{ fileId?: string }>();
  const navigate = useNavigate();
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [tab, setTab] = useState<Tab>("library");
  const [folderFile, setFolderFile] = useState<FolderFile | null>(null);
  const bots =
    useQuery({
      queryKey: queries.bootstrap.queryKey({ input: {} }),
      queryFn: () => takeInitialBootstrap(),
      select: (bootstrap) => bootstrap.bots,
    }).data ?? NO_BOTS;
  const previewing = tab === "library" ? Boolean(fileId) : folderFile !== null;

  const tabButton = (value: Tab, label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === value}
      onClick={() => setTab(value)}
      className={`h-9 rounded-md px-3 text-body-sm font-medium ${tab === value ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"}`}
    >
      {label}
    </button>
  );

  return (
    <div className="flex h-full min-w-0 bg-background text-foreground">
      <div
        className={`h-full w-full min-w-0 shrink-0 flex-col border-e border-border md:flex md:w-[400px] ${previewing ? "hidden" : "flex"}`}
      >
        <header className="flex shrink-0 items-center gap-3 px-4 pt-5 pb-3">
          <h1 className="flex-1 text-title font-semibold">
            <Trans>Files</Trans>
          </h1>
          <div role="tablist" aria-label={t`Files views`} className="flex gap-1">
            {tabButton("library", t`Library`)}
            {tabButton("folders", t`Folders`)}
          </div>
        </header>
        {tab === "library" ? (
          <Library
            bots={bots}
            selectedId={fileId}
            onOpen={(file) => navigate(`/app/files/${file.id}`)}
          />
        ) : (
          <Folders bots={bots} selected={folderFile} onOpen={setFolderFile} />
        )}
      </div>
      <div className={`h-full min-w-0 flex-1 ${previewing ? "flex" : "hidden md:flex"}`}>
        {tab === "library" && fileId ? (
          <ArtifactPreview
            key={fileId}
            artifactId={fileId}
            name={t`File`}
            showChat
            onClose={() => navigate("/app/files")}
          />
        ) : tab === "folders" && folderFile ? (
          <FolderPreview
            key={`${folderFile.botId}:${folderFile.root}:${folderFile.path}`}
            file={folderFile}
            onClose={() => setFolderFile(null)}
          />
        ) : (
          <div className="grid h-full w-full place-items-center p-8 text-center text-body text-muted-foreground">
            <Trans>Choose a file to see it here.</Trans>
          </div>
        )}
      </div>
    </div>
  );
}

function typeLabel(t: ReturnType<typeof useLingui>["t"], value: FileTypeClass): string {
  switch (value) {
    case "document":
      return t`Documents`;
    case "image":
      return t`Images`;
    case "video":
      return t`Videos`;
    case "audio":
      return t`Audio`;
    case "spreadsheet":
      return t`Spreadsheets`;
    case "presentation":
      return t`Presentations`;
    case "web":
      return t`Web pages`;
    case "code":
      return t`Code and data`;
    case "archive":
      return t`Archives`;
    default:
      return t`Other`;
  }
}

function BotSelect({
  bots,
  value,
  onChange,
  allLabel,
}: {
  bots: Bot[];
  value: string;
  onChange: (value: string) => void;
  allLabel?: string;
}) {
  const { t } = useLingui();
  return (
    <select
      aria-label={t`Agent`}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className={`${FIELD} max-w-40`}
    >
      {allLabel ? <option value="">{allLabel}</option> : null}
      {bots.map((bot) => (
        <option key={bot.id} value={bot.id}>
          {bot.name}
        </option>
      ))}
    </select>
  );
}

function Library({
  bots,
  selectedId,
  onOpen,
}: {
  bots: Bot[];
  selectedId?: string;
  onOpen: (file: LibraryFile) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [botId, setBotId] = useState("");
  const [typeClass, setTypeClass] = useState<FileTypeClass | "">("");
  const [range, setRange] = useState<DateRange>("all");
  const [typed, setTyped] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(typed.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [typed]);
  const from = useMemo(() => rangeStart(range, new Date()), [range]);
  const listing = useInfiniteQuery(
    queries.files.list.infiniteOptions({
      input: (cursor: string | undefined) => ({
        ...(botId ? { botId } : {}),
        ...(typeClass ? { typeClass } : {}),
        ...(from ? { from } : {}),
        ...(query ? { query } : {}),
        ...(cursor ? { cursor } : {}),
        limit: PAGE_SIZE,
      }),
      initialPageParam: undefined as string | undefined,
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
  );
  const items = listing.data?.pages.flatMap((page) => page.items) ?? null;
  const botNames = useMemo(() => new Map(bots.map((bot) => [bot.id, bot.name])), [bots]);
  const filtered = Boolean(botId || typeClass || from || query);

  return (
    <>
      <div className="flex shrink-0 flex-wrap gap-2 px-4 pb-3">
        <input
          type="search"
          aria-label={t`Search files by name`}
          placeholder={t`Search by name`}
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          className={`${FIELD} w-full`}
        />
        <BotSelect bots={bots} value={botId} onChange={setBotId} allLabel={t`All agents`} />
        <select
          aria-label={t`Type`}
          value={typeClass}
          onChange={(event) => setTypeClass(event.target.value as FileTypeClass | "")}
          className={FIELD}
        >
          <option value="">{t`All types`}</option>
          {FILE_TYPE_CLASSES.map((value) => (
            <option key={value} value={value}>
              {typeLabel(t, value)}
            </option>
          ))}
        </select>
        <select
          aria-label={t`Date`}
          value={range}
          onChange={(event) => setRange(event.target.value as DateRange)}
          className={FIELD}
        >
          <option value="all">{t`Any time`}</option>
          <option value="today">{t`Today`}</option>
          <option value="week">{t`Last 7 days`}</option>
          <option value="month">{t`Last 30 days`}</option>
        </select>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {listing.error && !items ? (
          <p role="alert" className="p-4 text-body text-destructive">
            {errorText(listing.error, t`Could not load files.`)}
          </p>
        ) : !items ? (
          <div className="grid place-items-center p-8">
            <Spinner />
          </div>
        ) : items.length === 0 ? (
          <p className="p-6 text-center text-body text-muted-foreground">
            {filtered ? (
              <Trans>No files match.</Trans>
            ) : (
              <Trans>
                Nothing here yet. Files your agents make for you show up here as they finish.
              </Trans>
            )}
          </p>
        ) : (
          <ul aria-label={t`Files`}>
            {items.map((file) => (
              <Row
                key={file.id}
                icon={<TypeIcon typeClass={file.typeClass} />}
                title={file.name}
                detail={[
                  file.botId ? botNames.get(file.botId) : undefined,
                  formatFileSize(file.size),
                  formatRelativeTime(file.createdAt),
                ]
                  .filter(Boolean)
                  .join(" · ")}
                selected={file.id === selectedId}
                onClick={() => onOpen(file)}
              />
            ))}
          </ul>
        )}
        {listing.hasNextPage ? (
          <div className="p-3 text-center">
            <Button
              variant="ghost"
              disabled={listing.isFetchingNextPage}
              onClick={() => void listing.fetchNextPage()}
            >
              <Trans>Load more</Trans>
            </Button>
          </div>
        ) : null}
      </div>
    </>
  );
}

function Folders({
  bots,
  selected,
  onOpen,
}: {
  bots: Bot[];
  selected: FolderFile | null;
  onOpen: (file: FolderFile | null) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [chosenBot, setChosenBot] = useState("");
  const [root, setRoot] = useState<FolderRoot>("home");
  const [path, setPath] = useState("");
  const botId = chosenBot || bots[0]?.id || "";
  const go = (nextRoot: FolderRoot, nextPath: string) => {
    setRoot(nextRoot);
    setPath(nextPath);
    onOpen(null);
  };
  const folder = useQuery(
    queries.files.browse.queryOptions({ input: botId ? { botId, root, path } : skipToken }),
  );
  const crumb = (label: string, target: string, last: boolean) => (
    <span key={`${target}|${label}`} className="flex min-w-0 items-center">
      <button
        type="button"
        disabled={last}
        onClick={() => go(root, target)}
        className={`truncate rounded px-1 py-0.5 text-body-sm ${last ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground"}`}
      >
        {label}
      </button>
      {last ? null : <ChevronRight size={14} className="shrink-0 text-muted-foreground" />}
    </span>
  );
  const trail = folder.data?.breadcrumb ?? [];

  return (
    <>
      <div className="flex shrink-0 flex-wrap gap-2 px-4 pb-2">
        <BotSelect
          bots={bots}
          value={botId}
          onChange={(value) => {
            setChosenBot(value);
            go(root, "");
          }}
        />
        <select
          aria-label={t`Folder`}
          value={root}
          onChange={(event) => go(event.target.value as FolderRoot, "")}
          className={FIELD}
        >
          <option value="home">{t`Agent's folder`}</option>
          <option value="shared">{t`Shared folder`}</option>
        </select>
      </div>
      <nav aria-label={t`Folder path`} className="flex shrink-0 flex-wrap items-center px-3 pb-2">
        {crumb(root === "home" ? t`Agent's folder` : t`Shared folder`, "", trail.length === 0)}
        {trail.map((part, index) => crumb(part.name, part.path, index === trail.length - 1))}
      </nav>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {!botId ? (
          <p className="p-6 text-center text-body text-muted-foreground">
            <Trans>There are no agents yet.</Trans>
          </p>
        ) : folder.error ? (
          <p role="alert" className="p-4 text-body text-destructive">
            {errorText(folder.error, t`Could not open this folder.`)}
          </p>
        ) : !folder.data ? (
          <div className="grid place-items-center p-8">
            <Spinner />
          </div>
        ) : folder.data.entries.length === 0 ? (
          <p className="p-6 text-center text-body text-muted-foreground">
            <Trans>This folder is empty.</Trans>
          </p>
        ) : (
          <ul aria-label={t`Folder contents`}>
            {folder.data.entries.map((entry: FolderEntry) => (
              <Row
                key={entry.path}
                icon={
                  entry.locked ? (
                    <Lock size={18} strokeWidth={1.7} />
                  ) : (
                    <TypeIcon typeClass={entry.typeClass} dir={entry.kind === "dir"} />
                  )
                }
                title={entry.name}
                detail={
                  entry.kind === "dir"
                    ? t`Folder`
                    : entry.locked
                      ? t`Not shown: looks like a credential`
                      : formatFileSize(entry.size)
                }
                disabled={entry.locked}
                selected={
                  selected?.botId === botId &&
                  selected.root === root &&
                  selected.path === entry.path
                }
                onClick={() =>
                  entry.kind === "dir"
                    ? go(root, entry.path)
                    : onOpen({ botId, root, path: entry.path, name: entry.name })
                }
              />
            ))}
          </ul>
        )}
        {folder.data?.truncated ? (
          <p className="p-3 text-center text-body-sm text-muted-foreground">
            <Trans>Only the first 500 entries are shown.</Trans>
          </p>
        ) : null}
      </div>
    </>
  );
}

function FolderPreview({ file, onClose }: { file: FolderFile; onClose: () => void }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const link = useQuery({
    ...queries.files.pathLink.queryOptions({
      input: { botId: file.botId, root: file.root, path: file.path },
    }),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  if (link.error) {
    return (
      <div className="grid h-full w-full place-items-center p-6 text-center text-body text-muted-foreground">
        <div>
          <p role="alert">{errorText(link.error, t`Could not open ${file.name}.`)}</p>
          <Button variant="ghost" className="mt-3" onClick={onClose}>
            <Trans>Close</Trans>
          </Button>
        </div>
      </div>
    );
  }
  return (
    <FilePreviewPane
      name={file.name}
      detail={link.data ? `${formatFileSize(link.data.size)} · ${file.path}` : file.path}
      links={link.data?.links ?? null}
      onClose={onClose}
    />
  );
}
