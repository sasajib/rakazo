/** Fork (FORK.md 1.47): the `files/*` procedures of the Files library. */
import { artifactsConfig } from "@rakazo/adapters";
import { filePreviewKind } from "@rakazo/contracts";
import { ClientError, secretLookingPath } from "@rakazo/core";
import { IsolationError } from "@rakazo/db";
import { backfillReplyFiles } from "../files/file-backfill.js";
import { fileLinkKey } from "../files/file-links.js";
import type { FileServiceDeps, LibraryFilters } from "../files/file-service.js";
import {
  browseFolder,
  findLibraryFile,
  linksFor,
  listLibraryFiles,
  resolveLinkedFile,
  toLibraryFile,
} from "../files/file-service.js";
import type { RouterContext } from "./context.js";

export function fileServiceDeps(deps: {
  prisma: FileServiceDeps["prisma"];
  artifacts: FileServiceDeps["artifacts"];
  sandbox: FileServiceDeps["sandbox"];
  home: FileServiceDeps["home"];
  /** A server-only secret every deployment has; the link key is derived from it under its own label. */
  env: { screenProxySecret: string };
}): FileServiceDeps {
  const config = artifactsConfig();
  return {
    prisma: deps.prisma,
    artifacts: deps.artifacts,
    sandbox: deps.sandbox,
    home: deps.home,
    config,
    linkKey: fileLinkKey(deps.env.screenProxySecret, config.linkSecret),
  };
}

export function filesRoutes(ctx: RouterContext) {
  const { deps, repos, groupRepos, authed } = ctx;
  // Built on first use: it derives a key from the server secret, which a router made for another
  // purpose (a test, a tool) may not carry.
  let built: FileServiceDeps | undefined;
  const files = () => {
    built ??= fileServiceDeps(deps);
    return built;
  };
  const list = async (actor: Parameters<typeof repos.getBot>[0], input: LibraryFilters) => {
    // A filter on an agent or a group is also the check that the caller may see it.
    if (input.botId) await repos.getBot(actor, input.botId);
    if (input.groupId) await groupRepos.getGroupTarget(actor, input.groupId);
    return listLibraryFiles(files(), actor, input);
  };
  return {
    files: {
      list: authed.files.list.handler(({ context, input }) => list(context.actor, input)),
      search: authed.files.search.handler(({ context, input }) => list(context.actor, input)),
      get: authed.files.get.handler(async ({ context, input }) => {
        const row = await findLibraryFile(files(), context.actor, input.fileId);
        return {
          file: toLibraryFile(row),
          links: linksFor(files(), {
            kind: "artifact",
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            artifactId: row.id,
          }),
        };
      }),
      browse: authed.files.browse.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (!bot.computer) throw new IsolationError();
        return browseFolder(files(), context.actor, bot, input.root, input.path);
      }),
      backfill: authed.files.backfill.handler(({ context, input }) =>
        backfillReplyFiles({ ...files(), events: deps.events }, context.actor, input),
      ),
      pathLink: authed.files.pathLink.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (!bot.computer) throw new IsolationError();
        const target = {
          kind: "path" as const,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          botId: bot.id,
          root: input.root,
          path: input.path,
        };
        // Resolved once here so a bad path, a folder, a credential-looking name or a missing
        // file is refused before any link exists.
        const file = await resolveLinkedFile(files(), target);
        if (secretLookingPath(input.path))
          throw new ClientError("FORBIDDEN", "This file is not served.");
        const clean = file.name;
        return {
          name: clean,
          size: file.size,
          previewKind: filePreviewKind(clean),
          links: linksFor(files(), {
            ...target,
            // The link carries the cleaned path, never the string the client sent.
            path: input.path
              .split("/")
              .filter((segment) => segment && segment !== ".")
              .join("/"),
          }),
        };
      }),
    },
  };
}
