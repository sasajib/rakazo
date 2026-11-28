import { Trans, useLingui } from "@lingui/react/macro";
import type { KnowledgeVaultNote, KnowledgeVaultSearch } from "@rakazo/contracts";
import { Badge, Button, ListSearchInput, SectionHeading, Spinner } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useSpaceQueries } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";

const NO_NOTES: KnowledgeVaultNote[] = [];

function when(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

/**
 * Fork (1.44): the owner's knowledge vault as his agents see it: what is indexed, when the index
 * last ran, what failed, and the agents' own search to try. Read-only: he edits the notes in
 * Obsidian. Shows nothing for a Space the deployment gives no vault.
 */
export function KnowledgeVaultSection() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const rpc = useSpaceRpc();
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [found, setFound] = useState<KnowledgeVaultSearch | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const statusQuery = useQuery({
    ...queries.knowledgeVault.status.queryOptions(),
    refetchOnMount: "always",
  });
  const status = statusQuery.data;
  const notesQuery = useQuery({
    ...queries.knowledgeVault.notes.queryOptions({ input: { filter: filter.trim() || undefined } }),
    enabled: Boolean(status?.enabled),
  });
  if (statusQuery.isPending || !status?.enabled) return null;
  const notes = notesQuery.data?.notes ?? NO_NOTES;

  async function search() {
    const text = query.trim();
    if (!text || searching) return;
    setSearching(true);
    setSearchError(null);
    try {
      setFound(await rpc.knowledgeVault.search({ query: text, limit: 8 }));
    } catch (error) {
      setSearchError(errorText(error));
    } finally {
      setSearching(false);
    }
  }

  return (
    <section className="space-y-3" data-testid="knowledge-vault-section">
      <div className="px-4">
        <SectionHeading variant="heading">
          <Trans>Knowledge vault</Trans>
        </SectionHeading>
        <p className="mt-1 text-body-sm text-muted-foreground">
          <Trans>
            Your notes folder, which every agent searches before research and adds to when a task
            ends. Edit the notes in Obsidian; this page only shows the index.
          </Trans>
        </p>
        <p className="mt-2 text-body-sm" data-testid="knowledge-vault-status">
          {t`${status.notes} notes, ${status.chunks} sections indexed`}
          {status.lastPassAt
            ? ` · ${t`last indexed ${when(status.lastPassAt)} (${status.lastPassMs ?? 0} ms)`}`
            : ` · ${t`not indexed yet`}`}
          {status.write ? "" : ` · ${t`agents may only read`}`}
          {status.indexing ? "" : ` · ${t`indexing is off`}`}
        </p>
        {status.lastError ? (
          <p role="alert" className="mt-1 text-body-sm text-destructive">
            {status.lastError}
          </p>
        ) : null}
        {status.missingEmbeddings > 0 ? (
          <p className="mt-1 text-body-sm text-muted-foreground">
            {t`${status.missingEmbeddings} sections wait for the embedding service and are found by words until then.`}
          </p>
        ) : null}
      </div>

      <form
        className="flex items-center gap-2 px-4"
        onSubmit={(event) => {
          event.preventDefault();
          void search();
        }}
      >
        <div className="min-w-0 flex-1">
          <ListSearchInput
            query={query}
            setQuery={setQuery}
            label={t`Search the vault as an agent does`}
            placeholder={t`Ask in your own words…`}
          />
        </div>
        <Button type="submit" variant="secondary" disabled={searching || !query.trim()}>
          {searching ? <Spinner aria-label={t`Searching…`} /> : <Trans>Search</Trans>}
        </Button>
      </form>
      {searchError ? (
        <p role="alert" className="px-4 text-body-sm text-destructive">
          {searchError}
        </p>
      ) : null}
      {found ? (
        <ul className="space-y-2 px-4" data-testid="knowledge-vault-results">
          {found.results.length === 0 ? (
            <li className="text-body-sm text-muted-foreground">
              <Trans>Nothing in the vault matches.</Trans>
            </li>
          ) : (
            found.results.map((result) => (
              <li key={result.path} className="rounded-lg bg-muted px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-body-sm">{result.path}</span>
                  <Badge variant="secondary">
                    {result.match === "words" ? t`words` : t`meaning`} {result.score.toFixed(2)}
                  </Badge>
                </div>
                {result.heading ? (
                  <div className="text-body-sm text-muted-foreground">{result.heading}</div>
                ) : null}
                <p className="mt-1 text-body-sm">{result.excerpt}</p>
              </li>
            ))
          )}
          <li className="text-body-sm text-muted-foreground">
            {found.method === "words"
              ? t`Searched by words only (the embedding service did not answer in time).`
              : t`Searched by meaning and words in ${found.ms} ms.`}
          </li>
        </ul>
      ) : null}

      <div className="px-4">
        <ListSearchInput
          query={filter}
          setQuery={setFilter}
          label={t`Filter notes`}
          placeholder={t`Filter by path or title`}
        />
      </div>
      {notesQuery.isError ? (
        <p role="alert" className="px-4 text-body-sm text-destructive">
          {errorText(notesQuery.error)}
        </p>
      ) : (
        <ul className="divide-y divide-border px-4" data-testid="knowledge-vault-notes">
          {notes.map((note) => (
            <li key={note.path} className="py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-body">{note.title}</span>
                <span className="shrink-0 text-body-sm text-muted-foreground">
                  {t`${note.chunks} sections`}
                </span>
              </div>
              <div className="truncate font-mono text-body-sm text-muted-foreground">
                {note.path}
              </div>
              {note.error ? (
                <div className="text-body-sm text-destructive">{note.error}</div>
              ) : note.missingEmbeddings > 0 ? (
                <div className="text-body-sm text-muted-foreground">
                  {t`${note.missingEmbeddings} sections wait for the embedding service`}
                </div>
              ) : null}
              <div className="text-body-sm text-muted-foreground">
                {t`changed ${when(note.mtime)} · indexed ${when(note.indexedAt)}`}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
