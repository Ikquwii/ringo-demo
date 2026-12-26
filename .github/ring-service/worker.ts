import { DurableObject } from "cloudflare:workers"
import { changePush, notify, parseChange, type Change, type PushEnv } from "./push"

interface Env extends PushEnv {
  RINGS: DurableObjectNamespace<RingSchedule>
}

const origins = new Set(["https://ikquwii.github.io", "http://127.0.0.1:4419"])
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
const route = new RegExp(`^/v1/(${uuid})(/push)?$`, "i")
const deviceId = new RegExp(`^${uuid}$`, "i")
const bearer = new RegExp(`^Bearer (${uuid})$`, "i")
const maxBytes = 8192

function hasFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field))
}

function validText(value: unknown, optional = false): value is string {
  return typeof value === "string" && value.length <= 250
    && !/[\uD800-\uDFFF]/u.test(value) && (optional || !!value.trim())
}

function encodeEntry(entry: unknown): string | undefined {
  if (entry === null) return "null"
  if (!hasFields(entry, ["name", "title", "city", "date", "time", "ring", "breedStart"])) return
  const { name, title, city, date, time, ring, breedStart } = entry
  if (!validText(name) || !validText(title) || !validText(city, true) || !validText(ring)) return
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return
  const parsed = new Date(date)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return
  if (typeof time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return
  if (typeof breedStart !== "boolean") return
  return JSON.stringify({ name, title, city, date, time, ring, breedStart })
}

async function readBody(request: Request): Promise<unknown> {
  if (!request.body) return null
  const reader = request.body.getReader()
  const bytes = new Uint8Array(maxBytes)
  let length = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (length + value.length > maxBytes) {
      await reader.cancel()
      return new Response(null, { status: 413 })
    }
    bytes.set(value, length)
    length += value.length
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes.subarray(0, length)))
}

export class RingSchedule extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS owner (secret TEXT NOT NULL)")
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS schedule (revision INTEGER NOT NULL, entry TEXT NOT NULL)")
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS push (
      device TEXT PRIMARY KEY, endpoint TEXT UNIQUE NOT NULL, data TEXT NOT NULL, expires INTEGER, pending INTEGER
    )`)
  }

  push(change: Change): Response {
    if (change.action === "enable" && (!this.env.VAPID_PUBLIC || !this.env.VAPID_PRIVATE)) {
      return new Response(null, { status: 503 })
    }
    return changePush(this.ctx.storage, change)
  }

  read(): Response {
    const [row] = this.ctx.storage.sql.exec<{ revision: number; entry: string }>(
      "SELECT revision, entry FROM schedule"
    ).toArray()
    if (!row) return new Response(null, { status: 404 })
    return Response.json({ revision: row.revision, entry: JSON.parse(row.entry) })
  }

  write(secret: string, revision: number, entry: string, id: string): Response {
    const { sql } = this.ctx.storage
    let changed = false
    const response = this.ctx.storage.transactionSync(() => {
      const [owner] = sql.exec("SELECT secret FROM owner").toArray()
      if (owner && owner.secret !== secret) return new Response(null, { status: 403 })
      const [current] = sql.exec<{ revision: number; entry: string }>(
        "SELECT revision, entry FROM schedule"
      ).toArray()
      if (current && (revision < current.revision || (revision === current.revision && entry !== current.entry))) {
        return new Response(null, { status: 409 })
      }
      if (!owner) {
        sql.exec("INSERT INTO owner VALUES (?)", secret)
        sql.exec("INSERT INTO schedule VALUES (?, ?)", revision, entry)
      } else if (current.revision !== revision) {
        sql.exec("UPDATE schedule SET revision = ?, entry = ?", revision, entry)
        if (entry === "null") {
          sql.exec("DELETE FROM push")
        } else if (current.entry !== "null") {
          const previous = JSON.parse(current.entry)
          const next = JSON.parse(entry)
          changed = previous.time !== next.time || previous.ring !== next.ring
        }
      }
      return Response.json({ revision })
    })
    if (changed) {
      this.ctx.waitUntil(notify(sql, this.env, id, revision, JSON.parse(entry)).catch(() => {
        console.warn("Push delivery failed")
      }))
    }
    return response
  }
}

async function handle(request: Request, env: Env): Promise<Response> {
  const path = new URL(request.url).pathname
  const match = route.exec(path)
  if (!match && path !== "/v1/push-key") return new Response(null, { status: 404 })
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: {
      "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
    } })
  }
  if (!match) {
    if (request.method !== "GET") return new Response(null, { status: 405 })
    if (!env.VAPID_PUBLIC || !env.VAPID_PRIVATE) return new Response(null, { status: 503 })
    return Response.json({ publicKey: env.VAPID_PUBLIC })
  }
  const id = match[1].toLowerCase()
  const schedule = env.RINGS.getByName(id)
  const push = !!match[2]
  if (!push && request.method === "GET") return schedule.read()
  if (request.method !== (push ? "POST" : "PUT")) return new Response(null, { status: 405 })
  const secret = bearer.exec(request.headers.get("Authorization") ?? "")?.[1]?.toLowerCase()
  if (!push && (!secret || secret === id)) return new Response(null, { status: 403 })
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return new Response(null, { status: 415 })
  }
  let body: unknown
  try {
    body = await readBody(request)
  } catch {
    return new Response(null, { status: 400 })
  }
  if (body instanceof Response) return body
  if (push) {
    const change = await parseChange(body, deviceId).catch(() => undefined)
    if (!change) return new Response(null, { status: 400 })
    return await schedule.push(change)
  }
  if (hasFields(body, ["revision", "entry"]) && typeof body.revision === "number"
    && Number.isSafeInteger(body.revision) && body.revision > 0) {
    const entry = encodeEntry(body.entry)
    if (entry !== undefined && secret) return schedule.write(secret, body.revision, entry, id)
  }
  return new Response(null, { status: 400 })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("Origin")
    let response: Response
    try {
      response = origin && !origins.has(origin)
        ? new Response(null, { status: 403 })
        : await handle(request, env)
    } catch {
      response = new Response(null, { status: 500 })
    }
    const result = new Response(response.body, response)
    result.headers.set("Cache-Control", "no-store")
    result.headers.set("Vary", "Origin")
    if (origin && origins.has(origin)) result.headers.set("Access-Control-Allow-Origin", origin)
    return result
  },
}
