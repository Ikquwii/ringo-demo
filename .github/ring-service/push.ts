import { buildPushPayload } from "@block65/webcrypto-web-push"

export interface PushEnv {
  VAPID_PUBLIC?: string
  VAPID_PRIVATE?: string
}

type Subscription = {
  endpoint: string
  expirationTime: number | null
  keys: { auth: string; p256dh: string }
}

export type Change = {
  action: "enable" | "disable" | "status"
  device: string
  subscription?: Subscription
}

type Entry = { name: string; time: string; ring: string; breedStart: boolean }

const maxSubscribers = 100

function validEndpoint(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 4096 || !value.startsWith("https://")) return false
  const url = new URL(value)
  if (url.href !== value || url.username || url.password || url.port || url.hash) return false
  const { hostname, pathname } = url
  if (hostname === "fcm.googleapis.com") return /^\/fcm\/send\/[^/]+$/.test(pathname)
  if (hostname === "updates.push.services.mozilla.com") return /^\/wpush\/v[12]\/[^/]+$/.test(pathname)
  if (/^[a-z0-9-]+\.push\.apple\.com$/.test(hostname)) {
    return /^\/[^/]+$/.test(pathname)
  }
  return /^(?:[a-z0-9-]+\.)?notify\.windows\.com$/.test(hostname)
    && pathname.startsWith("/w/") && (pathname.length > 3 || !!url.searchParams.get("token"))
}

function decodeKey(value: unknown, length: number) {
  if (typeof value !== "string" || value.length !== Math.ceil(length * 4 / 3)
    || !/^[A-Za-z0-9_-]+$/.test(value)) throw Error("Invalid key")
  const bytes = atob(value.replace(/-/g, "+").replace(/_/g, "/"))
  if (bytes.length !== length || btoa(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") !== value) {
    throw Error("Invalid key")
  }
  return Uint8Array.from(bytes, char => char.charCodeAt(0))
}

export async function parseChange(value: unknown, deviceId: RegExp): Promise<Change | undefined> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  const { action, device, subscription } = value as Record<string, unknown>
  if (action !== "enable" && action !== "disable" && action !== "status") return
  if (typeof device !== "string" || !deviceId.test(device)) return
  if (Object.keys(value).length !== (subscription === undefined ? 2 : 3)) return
  const change: Change = { action, device: device.toLowerCase() }
  if (subscription === undefined) return action === "enable" ? undefined : change
  if (!subscription || typeof subscription !== "object" || Object.keys(subscription).length !== 3) return
  const { endpoint, expirationTime, keys } = subscription as Subscription
  if (!validEndpoint(endpoint) || !keys || Object.keys(keys).length !== 2) return
  if (expirationTime !== null && (!Number.isSafeInteger(expirationTime) || expirationTime <= 0)) return
  if (action === "enable" && expirationTime !== null && expirationTime <= Date.now()) return
  const { auth, p256dh } = keys
  decodeKey(auth, 16)
  await crypto.subtle.importKey("raw", decodeKey(p256dh, 65), { name: "ECDH", namedCurve: "P-256" }, false, [])
  change.subscription = { endpoint, expirationTime, keys: { auth, p256dh } }
  return change
}

export function changePush(storage: DurableObjectStorage, change: Change): Response {
  const { sql } = storage
  const { action, device, subscription } = change
  return storage.transactionSync(() => {
    sql.exec("DELETE FROM push WHERE expires <= ?", Date.now())
    const [current] = sql.exec<{ data: string }>("SELECT data FROM push WHERE device = ?", device).toArray()
    if (action !== "enable") {
      const saved: Subscription | undefined = current && JSON.parse(current.data)
      const matches = !!saved && (!subscription || (saved.endpoint === subscription.endpoint
        && saved.keys.auth === subscription.keys.auth && saved.keys.p256dh === subscription.keys.p256dh))
      if (matches && action === "disable") sql.exec("DELETE FROM push WHERE device = ?", device)
      return Response.json({ enabled: matches && action === "status" })
    }
    if (!subscription) return new Response(null, { status: 400 })
    if (!sql.exec("SELECT 1 FROM schedule WHERE entry != 'null'").toArray().length) {
      return new Response(null, { status: 404 })
    }
    const [existing] = sql.exec<{ device: string; data: string }>(
      "SELECT device, data FROM push WHERE endpoint = ?", subscription.endpoint
    ).toArray()
    if (existing && existing.device !== device) {
      const previous: Subscription = JSON.parse(existing.data)
      if (previous.keys.auth !== subscription.keys.auth || previous.keys.p256dh !== subscription.keys.p256dh) {
        return new Response(null, { status: 409 })
      }
      // Recover a subscription when the browser cleared the local device ID.
      sql.exec("DELETE FROM push WHERE device = ?", existing.device)
    }
    if (!current && sql.exec<{ total: number }>("SELECT COUNT(*) AS total FROM push").one().total >= maxSubscribers) {
      return new Response(null, { status: 429 })
    }
    const data = JSON.stringify(subscription)
    if (current?.data !== data) {
      sql.exec("INSERT OR REPLACE INTO push (device, endpoint, data, expires) VALUES (?, ?, ?, ?)",
        device, subscription.endpoint, data, subscription.expirationTime)
    }
    return Response.json({ enabled: true })
  })
}

async function send(endpoint: string, payload: RequestInit): Promise<number> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    const response = await fetch(endpoint, { ...payload, redirect: "manual", signal: controller.signal })
    await response.body?.cancel()
    if (response.status === 429 || response.status >= 500) {
      const retry = response.headers.get("Retry-After")
      if (retry && (!/^\d+$/.test(retry) || Number(retry) > 2)) return 0
    }
    return response.status
  } catch {
    return 502
  } finally {
    clearTimeout(timer)
  }
}

export async function notify(sql: SqlStorage, env: PushEnv, id: string, revision: number, entry: Entry) {
  if (!env.VAPID_PUBLIC || !env.VAPID_PRIVATE) return
  const vapid = {
    subject: "https://ikquwii.github.io/",
    publicKey: env.VAPID_PUBLIC,
    privateKey: env.VAPID_PRIVATE,
  }
  const time = entry.breedStart ? "Начало породного ринга" : "Время выхода"
  const data = {
    id, revision, title: "Расписание изменилось",
    body: `${entry.name} · ${time} ${entry.time} · Ринг ${entry.ring}`,
  }
  const topic = id.replace(/-/g, "")
  sql.exec("DELETE FROM push WHERE expires <= ?", Date.now())
  sql.exec("UPDATE push SET pending = ?", revision)
  const rows = sql.exec<{ device: string; data: string }>("SELECT device, data FROM push").toArray()
  async function deliver({ device, data: stored }: typeof rows[number]) {
    const subscription: Subscription = JSON.parse(stored)
    const payload = await buildPushPayload({ data, options: { ttl: 900, topic } }, subscription, vapid)
    const active = () => sql.exec(
      "SELECT 1 FROM push WHERE device = ? AND pending = ? AND (expires IS NULL OR expires > ?)",
      device, revision, Date.now()
    ).toArray().length > 0
    if (!active()) return
    let status = await send(subscription.endpoint, payload)
    if (status === 429 || status >= 500) {
      await new Promise(resolve => setTimeout(resolve, 2000))
      if (!active()) return
      status = await send(subscription.endpoint, payload)
    }
    if (status === 404 || status === 410) {
      sql.exec("DELETE FROM push WHERE device = ? AND data = ? AND pending = ?", device, stored, revision)
    }
  }
  for (let offset = 0; offset < rows.length; offset += 6) {
    const results = await Promise.allSettled(rows.slice(offset, offset + 6).map(deliver))
    if (results.some(result => result.status === "rejected")) console.warn("Push delivery failed")
  }
}
