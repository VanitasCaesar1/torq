// The Cloudflare API calls `cutover` and `abort` make (move-to-docker.md, PR M2, "Credentials"). Every call goes through
// `ctx.fetch`, so a test fake sees all of them, and a failure stops with Cloudflare's own message. The token is held in
// memory only: it is registered with the output masker and never printed.
import type { Context } from '../context'
import { CliError } from '../errors'

const API = 'https://api.cloudflare.com/client/v4'

interface Envelope<T> {
  success?: boolean
  errors?: { code?: number; message?: string }[]
  result?: T
}

export interface DomainRecord {
  id: string
  hostname: string
}

export class CloudflareApi {
  constructor(
    private readonly ctx: Pick<Context, 'fetch'>,
    private readonly token: string,
    private readonly accountId: string,
  ) {}

  private async call<T>(what: string, path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${this.token}`)
    if (init.body !== undefined) headers.set('content-type', 'application/json')
    let response: Response
    try {
      response = await this.ctx.fetch(`${API}${path}`, { ...init, headers })
    } catch (error) {
      throw new CliError(
        `${what} failed: could not reach Cloudflare (${error instanceof Error ? error.message : error})`,
      )
    }
    const text = await response.text()
    let body: Envelope<T> = {}
    try {
      body = JSON.parse(text) as Envelope<T>
    } catch {
      // Reported below with the status.
    }
    if (!response.ok || body.success === false) {
      const messages = (body.errors ?? []).map((e) =>
        e.code === undefined ? e.message : `${e.message} [code: ${e.code}]`,
      )
      const reason = messages.filter(Boolean).join('; ') || `status ${response.status}`
      throw new CliError(`${what} failed: Cloudflare said ${reason}`)
    }
    return body.result as T
  }

  /**
   * The zone of a host: `GET /zones?name=<suffix>`, trying the host's own name and then each parent suffix from longest
   * to shortest, down to two labels.
   */
  async findZone(host: string): Promise<{ id: string; name: string }> {
    const labels = host.split('.')
    for (let start = 0; start <= labels.length - 2; start += 1) {
      const name = labels.slice(start).join('.')
      const zones = await this.call<{ id: string; name: string }[]>(
        `looking up the zone ${name}`,
        `/zones?name=${encodeURIComponent(name)}`,
      )
      const found = zones?.find((zone) => zone.name === name)
      if (found) return found
    }
    throw new CliError(
      `no Cloudflare zone for ${host} on this token. The token needs Zone, Zone, Read on the zone that holds the name`,
    )
  }

  /** The Custom Domain of a host: `GET /accounts/<account>/workers/domains?hostname=<host>`. Null when none is attached. */
  async findCustomDomain(host: string): Promise<DomainRecord | null> {
    // Confirmed by the spike (2026-12-19): the list endpoint gives the domain id the detach takes.
    const domains = await this.call<{ id: string; hostname: string }[]>(
      `looking up the Custom Domain ${host}`,
      `/accounts/${encodeURIComponent(this.accountId)}/workers/domains?hostname=${encodeURIComponent(host)}`,
    )
    return domains?.find((domain) => domain.hostname === host) ?? null
  }

  /**
   * `DELETE /accounts/<account>/workers/domains/<id>`: detaches a Custom Domain from its Worker. The hostname stops serving
   * within seconds, and the wrangler OAuth token can call it (spike, 2026-12-19).
   */
  async detachCustomDomain(id: string, host: string): Promise<void> {
    await this.call(
      `detaching the Custom Domain ${host}`,
      `/accounts/${encodeURIComponent(this.accountId)}/workers/domains/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    )
  }

  /** The DNS records a zone holds for a name. */
  async listDnsRecords(zoneId: string, name: string): Promise<{ id: string; type: string; content: string }[]> {
    return (
      (await this.call<{ id: string; type: string; content: string }[]>(
        `listing the DNS records of ${name}`,
        `/zones/${encodeURIComponent(zoneId)}/dns_records?name=${encodeURIComponent(name)}`,
      )) ?? []
    )
  }

  /** `POST /zones/<zone>/dns_records`: an A or AAAA record, DNS only, with a 60-second TTL. Returns its id. */
  async createDnsRecord(
    zoneId: string,
    record: { type: 'A' | 'AAAA'; name: string; content: string },
  ): Promise<string> {
    const created = await this.call<{ id: string }>(
      `creating the ${record.type} record for ${record.name}`,
      `/zones/${encodeURIComponent(zoneId)}/dns_records`,
      { method: 'POST', body: JSON.stringify({ ...record, proxied: false, ttl: 60 }) },
    )
    return created.id
  }

  /** `DELETE /zones/<zone>/dns_records/<id>`. A record that is already gone is not an error. */
  async deleteDnsRecord(zoneId: string, id: string, name: string): Promise<void> {
    try {
      await this.call(
        `deleting a DNS record of ${name}`,
        `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(id)}`,
        {
          method: 'DELETE',
        },
      )
    } catch (error) {
      if (error instanceof CliError && /not found|does not exist|\b81044\b/i.test(error.message)) return
      throw error
    }
  }
}
