import { registryKey } from "./registryKey.mjs"

const bearer = /^Bearer ([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/i

export async function readBody(request: Request, limit: number) {
  if (!request.body || Number(request.headers.get("Content-Length")) > limit) return null
  const reader = request.body.getReader()
  const buffer = new Uint8Array(limit)
  let length = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return buffer.buffer.slice(0, length)
    if (length + value.length > limit) {
      await reader.cancel()
      return null
    }
    buffer.set(value, length)
    length += value.length
  }
}

export function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("")
}

const ttl = 48 * 60 * 60 * 1000
const hour = 60 * 60 * 1000
const encoder = new TextEncoder()
const digest = (text: string) => crypto.subtle.digest("SHA-256", encoder.encode(text))

export async function ownerHash(auth: string) {
  const token = bearer.exec(auth)?.[1]
  return token ? hex(await digest(token.toLowerCase())) : ""
}

type Operation =
  | { action: "status" | "cancel", owner: string }
  | { action: "start", owner: string, requestId: string, proof: string }
  | { action: "approve" | "reject", requestId: string, proof: string }

export async function ownershipRequest(request: Request, admin?: string): Promise<Operation | number> {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return 415
  const body = await readBody(request, 1024)
  if (!body) return 413
  let data
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body))
  } catch {
    return 400
  }
  const action = data?.action
  const auth = request.headers.get("Authorization") ?? ""
  const operator = action === "approve" || action === "reject"
  let owner = ""
  if (operator) {
    const token = /^Bearer ([a-f0-9]{64})$/i.exec(auth)?.[1]
    if (!token || !admin || !/^[a-f0-9]{64}$/i.test(admin) ||
        !crypto.subtle.timingSafeEqual(await digest(token), await digest(admin))) return 403
  } else {
    owner = await ownerHash(auth)
    if (!owner) return 403
    if (action === "status" || action === "cancel") return { action, owner }
    if (action !== "start") return 400
  }
  const { kind, number } = data
  if (kind !== "stamp" && kind !== "pedigree") return 400
  if (typeof number !== "string" || number.length > 100 || !/^[\p{L}0-9 -]+$/u.test(number)) return 400
  const normalized = registryKey(number)
  if (normalized.length < 3 || normalized.length > 64) return 400
  if (kind === "stamp" && (!/\p{L}/u.test(normalized) || !/\d/.test(normalized))) return 400
  if (kind === "pedigree" && normalized.replace(/\D/g, "").length < 3) return 400
  const requestId = operator ? data.requestId : crypto.randomUUID()
  if (typeof requestId !== "string" || !bearer.test("Bearer " + requestId)) return 400
  const proof = hex(await digest(JSON.stringify([requestId, kind, normalized])))
  return operator ? { action, requestId, proof } : { action: "start", owner, requestId, proof }
}

export function approvedOwner(sql: SqlStorage) {
  sql.exec("CREATE TABLE IF NOT EXISTS claims (owner TEXT PRIMARY KEY, requestId TEXT UNIQUE, proof TEXT, status TEXT, expires INTEGER)")
  return sql.exec("SELECT owner FROM claims WHERE status = 'approved'").toArray()[0]?.owner
}

export async function ownership(storage: DurableObjectStorage, operation?: Operation) {
  const sql = storage.sql
  const now = Date.now()
  const winner = approvedOwner(sql)
  sql.exec("DELETE FROM claims WHERE expires <= ?", now)
  sql.exec("CREATE TABLE IF NOT EXISTS attempts (created INTEGER)")
  sql.exec("DELETE FROM attempts WHERE created <= ?", now - hour)
  if (!operation) {
    const next = sql.exec<{ due: number | null }>(
      "SELECT MIN(due) AS due FROM (SELECT expires AS due FROM claims UNION ALL SELECT created + ? FROM attempts)", hour
    ).one().due
    if (next !== null) await storage.setAlarm(next)
    return new Response(null, { status: 204 })
  }
  const conflict = () => new Response(null, { status: 409 })
  const { action } = operation
  if (action === "approve" || action === "reject") {
    const match = sql.exec("SELECT owner FROM claims WHERE requestId = ? AND proof = ? AND status = 'pending'",
      operation.requestId, operation.proof).toArray()[0]
    if (!match || winner) return conflict()
    const status = action === "approve" ? "approved" : "rejected"
    storage.transactionSync(() => {
      if (action === "approve") sql.exec("DELETE FROM claims WHERE owner != ?", match.owner)
      sql.exec("UPDATE claims SET status = ?, requestId = NULL, proof = NULL, expires = ? WHERE owner = ?",
        status, action === "approve" ? null : now + ttl, match.owner)
    })
    return Response.json({ status })
  }
  if (!("owner" in operation)) return conflict()
  const owner = operation.owner
  const current = sql.exec("SELECT status, requestId FROM claims WHERE owner = ?", owner).toArray()[0]
  if (action === "status") {
    return Response.json(current?.status === "pending" ? current : { status: current?.status ?? "none" })
  }
  if (action === "cancel") {
    if (current?.status === "approved") return conflict()
    sql.exec("DELETE FROM claims WHERE owner = ?", owner)
    return Response.json({ status: "none" })
  }
  if (operation.action !== "start" || winner || current?.status === "pending") return conflict()
  if (sql.exec("SELECT created FROM attempts").toArray().length >= 5 ||
      sql.exec("SELECT owner FROM claims WHERE status = 'pending'").toArray().length >= 5) {
    return new Response(null, { status: 429 })
  }
  storage.transactionSync(() => {
    sql.exec("INSERT INTO attempts VALUES (?)", now)
    sql.exec("INSERT OR REPLACE INTO claims VALUES (?, ?, ?, 'pending', ?)",
      owner, operation.requestId, operation.proof, now + ttl)
  })
  if (await storage.getAlarm() === null) await storage.setAlarm(now + hour)
  return Response.json({ status: "pending", requestId: operation.requestId })
}
