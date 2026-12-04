import { AdminApi } from "./api";
import { findAppRoot, readTorqConfig, requireServer, type TorqConfig } from "./config";
import type { Context } from "./context";

/** Config and an admin client for commands that call the server. */
export async function openSession(ctx: Context): Promise<{ root: string; config: TorqConfig; api: AdminApi }> {
  const root = findAppRoot(ctx.cwd);
  const config = await readTorqConfig(root);
  const { server, token } = await requireServer(root, config, ctx);
  return { root, config, api: new AdminApi(server, token, ctx.fetch) };
}
