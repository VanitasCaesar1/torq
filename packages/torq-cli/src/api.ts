import type {
  ApiError,
  BinariesResponse,
  CreateReleaseResponse,
  InsightsResponse,
  ListReleasesResponse,
  PatchReleaseRequest,
  Platform,
  Release,
  RollbackRequest,
} from "torq-protocol";
import { CliError } from "./errors";

/** A thin wrapper over the admin endpoints. */
export class AdminApi {
  constructor(
    private readonly server: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch,
  ) {}

  private async call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.token}`);
    let response: Response;
    try {
      response = await this.doFetch(`${this.server}${path}`, { ...init, headers });
    } catch (error) {
      throw new CliError(`could not reach ${this.server}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const text = await response.text();
    if (!response.ok) {
      let detail = text.slice(0, 200);
      try {
        const body = JSON.parse(text) as ApiError;
        detail = `${body.error}: ${body.message}`;
      } catch {
        // Not JSON; keep the raw text.
      }
      throw new CliError(`server answered ${response.status} (${detail})`);
    }
    return JSON.parse(text) as T;
  }

  private json(method: string, body: unknown): RequestInit {
    return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  }

  async createRelease(input: {
    manifest: string;
    signature: string;
    bundle: Uint8Array<ArrayBuffer>;
    rolloutPercent: number;
  }): Promise<Release> {
    const form = new FormData();
    form.set("manifest", input.manifest);
    form.set("signature", input.signature);
    form.set("rolloutPercent", String(input.rolloutPercent));
    form.set("bundle", new Blob([input.bundle]), "main.hbc");
    const result = await this.call<CreateReleaseResponse>("/v1/admin/releases", { method: "POST", body: form });
    return result.release;
  }

  async listReleases(query: { appId: string; platform: Platform; channel: string; limit?: number }): Promise<Release[]> {
    const params = new URLSearchParams({ appId: query.appId, platform: query.platform, channel: query.channel });
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    return (await this.call<ListReleasesResponse>(`/v1/admin/releases?${params}`)).releases;
  }

  async patchRelease(id: string, patch: PatchReleaseRequest): Promise<Release> {
    const result = await this.call<CreateReleaseResponse>(`/v1/admin/releases/${encodeURIComponent(id)}`, this.json("PATCH", patch));
    return result.release;
  }

  rollback(request: RollbackRequest): Promise<{ disabled: number; enabledId: string | null }> {
    return this.call("/v1/admin/rollback", this.json("POST", request));
  }

  async binaries(query: { appId: string; platform: Platform }): Promise<BinariesResponse["binaries"]> {
    const params = new URLSearchParams(query);
    return (await this.call<BinariesResponse>(`/v1/admin/binaries?${params}`)).binaries;
  }

  async insights(query: { appId: string; platform: Platform; channel: string; days: number }): Promise<InsightsResponse["rows"]> {
    const params = new URLSearchParams({
      appId: query.appId,
      platform: query.platform,
      channel: query.channel,
      days: String(query.days),
    });
    return (await this.call<InsightsResponse>(`/v1/admin/insights?${params}`)).rows;
  }
}
