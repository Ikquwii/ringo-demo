import { DurableObject } from "cloudflare:workers"
import { registryKey } from "./registryKey.mjs"
import { ownership, ownershipRequest, approvedOwner, readBody, hex, ownerHash } from "./ownership"

const limit = 500000
export async function community(
  request: Request,
  objects: DurableObjectNamespace,
  check: (breed: string, name: string, photo: boolean) => Promise<number>,
  admin?: string,
) {
  const isOwnership = new URL(request.url).pathname === "/ownership"
  const headers = {
    "Access-Control-Allow-Origin": request.headers.get("Origin") ?? "https://ikquwii.github.io",
    "Access-Control-Allow-Methods": isOwnership ? "POST, OPTIONS" : "GET, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Photo-Consent, If-None-Match",
    "Access-Control-Expose-Headers": "ETag",
    "Cache-Control": "no-store",
    Vary: "Origin",
    "X-Content-Type-Options": "nosniff",
  }
  const empty = (status: number) => new Response(null, { status, headers })
  const method = request.method
  if (method === "OPTIONS") return empty(204)
  if (isOwnership ? method !== "POST" : !["GET", "PUT", "DELETE"].includes(method)) return empty(405)
  const params = new URL(request.url).searchParams
  const name = params.get("name") ?? ""
  const breed = params.get("breed") ?? ""
  if (!name || !breed || name.length > 160 || breed.length > 140 ||
      params.getAll("name").length !== 1 || params.getAll("breed").length !== 1 ||
      name !== registryKey(name) || breed !== registryKey(breed)) return empty(400)

  try {
    // A publisher must still be able to delete a photo after a catalogue change.
    if (method !== "DELETE") {
      const status = await check(breed, name, false)
      if (status !== 200) return empty(status)
    }
    const target = objects.get(objects.idFromName(breed + "|" + name))
    const internal = new Headers()
    let body: ArrayBuffer | string | undefined
    if (isOwnership) {
      const result = await ownershipRequest(request, admin)
      if (typeof result === "number") return empty(result)
      body = JSON.stringify(result)
    } else if (method === "GET") {
      internal.set("If-None-Match", request.headers.get("If-None-Match") ?? "")
    } else {
      const owner = await ownerHash(request.headers.get("Authorization") ?? "")
      if (!owner) return empty(403)
      internal.set("X-Owner", owner)
    }
    if (method === "PUT") {
      if (request.headers.get("X-Photo-Consent") !== "1") return empty(403)
      if (request.headers.get("Content-Type")?.toLowerCase() !== "image/jpeg") return empty(415)
      const photo = await readBody(request, limit)
      if (!photo) return empty(413)
      if (!validJpeg(new Uint8Array(photo))) return empty(400)
      const permission = await target.fetch("https://photo.internal/", { method: "HEAD", headers: internal })
      if (permission.status !== 204) return empty(permission.status)
      const source = await check(breed, name, true)
      if (source !== 200) return empty(source)
      internal.set("ETag", '"' + hex(await crypto.subtle.digest("SHA-256", photo)) + '"')
      body = photo
    }
    const result = await target.fetch("https://photo.internal/", { method, headers: internal, body })
    const response = new Response(result.body, { status: result.status, headers })
    for (const key of ["ETag", "Content-Type"]) {
      const value = result.headers.get(key)
      if (value) response.headers.set(key, value)
    }
    return response
  } catch {
    return empty(503)
  }
}

export class CommunityPhoto extends DurableObject {
  async alarm() {
    await ownership(this.ctx.storage)
  }

  async fetch(request: Request) {
    const sql = this.ctx.storage.sql
    const empty = (status: number) => new Response(null, { status })
    if (request.method === "POST") return ownership(this.ctx.storage, await request.json())
    sql.exec("CREATE TABLE IF NOT EXISTS photo (id INTEGER PRIMARY KEY, owner TEXT, etag TEXT, jpeg BLOB)")
    if (request.method === "GET") {
      const row = sql.exec<{ etag: string, jpeg: ArrayBuffer }>("SELECT etag, jpeg FROM photo WHERE id = 1").toArray()[0]
      if (!row) return empty(404)
      const tags = request.headers.get("If-None-Match")?.split(",") ?? []
      const headers = { ETag: row.etag }
      if (tags.some(tag => tag.trim() === "*" || tag.trim().replace(/^W\//, "") === row.etag)) {
        return new Response(null, { status: 304, headers })
      }
      return new Response(row.jpeg, { headers: { ...headers, "Content-Type": "image/jpeg" } })
    }
    const owner = request.headers.get("X-Owner")
    if (!owner) return empty(403)
    if (request.method === "HEAD") return empty(approvedOwner(sql) === owner ? 204 : 403)
    if (request.method === "DELETE") {
      const current = sql.exec("SELECT owner FROM photo WHERE id = 1").toArray()[0]
      if (current && current.owner !== owner) return empty(403)
      sql.exec("DELETE FROM photo WHERE id = 1")
      return empty(204)
    }
    if (request.method !== "PUT") return empty(405)
    const jpeg = await request.arrayBuffer()
    const etag = request.headers.get("ETag")!
    // Read and write in the same synchronous turn after all asynchronous work.
    const current = sql.exec("SELECT owner, etag FROM photo WHERE id = 1").toArray()[0]
    if (approvedOwner(sql) !== owner) return empty(403)
    if (current?.owner !== owner || current?.etag !== etag) {
      sql.exec("INSERT OR REPLACE INTO photo VALUES (1, ?, ?, ?)", owner, etag, jpeg)
    }
    return new Response(null, { status: current ? 200 : 201, headers: { ETag: etag } })
  }
}

// Accept single-scan baseline JPEGs produced by canvas. Check the entropy stream
// through the last MCU so a marker-only file cannot masquerade as an image.
function validJpeg(data: Uint8Array) {
  const view = new DataView(data.buffer)
  const word = (offset: number) => view.getUint16(offset)
  const quant = new Set<number>()
  const tables = new Map<number, Map<number, number>>()
  const components = new Map<number, number>()
  let width = 0, height = 0, maxX = 0, maxY = 0
  let offset = 2
  try {
    if (word(0) !== 0xffd8 || word(data.length - 2) !== 0xffd9) return false
    while (offset < data.length - 2) {
      const marker = word(offset)
      const length = word(offset + 2)
      const end = offset + 2 + length
      offset += 4
      if (length < 2 || end > data.length - 2) return false
      if (marker === 0xffe0) {
        if (offset !== 6 || length !== 16 || word(offset) !== 0x4a46 ||
            word(offset + 2) !== 0x4946 || data[offset + 4] || word(end - 2)) return false
      } else if (marker === 0xffdb) {
        while (offset < end) {
          const id = data[offset++]
          if (id > 3 || offset + 64 > end || data.subarray(offset, offset + 64).includes(0)) return false
          quant.add(id)
          offset += 64
        }
      } else if (marker === 0xffc4) {
        while (offset < end) {
          const id = data[offset++]
          if ((id & ~0x13) || offset + 16 > end) return false
          const counts = data.subarray(offset, offset + 16)
          offset += 16
          const symbols = new Map<number, number>()
          let code = 1
          for (const count of counts) {
            code *= 2
            for (let i = 0; i < count; i++) {
              if (offset >= end || (code & (code + 1)) === 0) return false
              symbols.set(code++, data[offset++])
            }
          }
          if (!symbols.size || symbols.size > 256) return false
          tables.set(id, symbols)
        }
      } else if (marker === 0xffc0) {
        if (width || data[offset] !== 8) return false
        height = word(offset + 1)
        width = word(offset + 3)
        const count = data[offset + 5]
        if (!width || !height || width > 1024 || height > 1024 ||
            ![1, 3].includes(count) || length !== 8 + count * 3) return false
        offset += 6
        while (offset < end) {
          const id = data[offset++]
          const sampling = data[offset++]
          const x = sampling >> 4, y = sampling & 15
          if (components.has(id) || !x || !y || x > 4 || y > 4 || !quant.has(data[offset++])) return false
          components.set(id, x * y)
          maxX = Math.max(maxX, x)
          maxY = Math.max(maxY, y)
        }
      } else if (marker === 0xffda) {
        const count = data[offset++]
        if (!width || count !== components.size || length !== 6 + count * 2) return false
        const blocks: [Map<number, number>, Map<number, number>][] = []
        for (let i = 0; i < count; i++) {
          const id = data[offset++]
          const selector = data[offset++]
          const dc = tables.get(selector >> 4), ac = tables.get(16 + (selector & 15))
          const repetitions = components.get(id)
          if (!dc || !ac || !repetitions) return false
          components.delete(id)
          for (let n = 0; n < repetitions; n++) blocks.push([dc, ac])
        }
        if (blocks.length > 10 || word(offset) !== 63 || data[offset + 2]) return false
        const units = Math.ceil(width / (8 * maxX)) * Math.ceil(height / (8 * maxY))
        return validScan(data, end, units, blocks)
      } else {
        return false
      }
      offset = end
    }
  } catch {
    return false
  }
  return false
}

function validScan(data: Uint8Array, offset: number, units: number, blocks: [Map<number, number>, Map<number, number>][]) {
  let bits = 0, byte = 0
  function bit() {
    if (!bits) {
      if (offset >= data.length - 2) throw Error("Truncated scan")
      byte = data[offset++]
      if (byte === 255 && data[offset++] !== 0) throw Error("Unexpected marker")
      bits = 8
    }
    return (byte >> --bits) & 1
  }
  function symbol(table: Map<number, number>) {
    let code = 1
    for (let i = 0; i < 16; i++) {
      code = code * 2 + bit()
      const value = table.get(code)
      if (value !== undefined) return value
    }
    throw Error("Invalid Huffman code")
  }
  for (let unit = 0; unit < units; unit++) {
    for (const [dc, ac] of blocks) {
      const size = symbol(dc)
      if (size > 11) return false
      for (let i = 0; i < size; i++) bit()
      let coefficient = 1
      while (coefficient < 64) {
        const value = symbol(ac)
        if (!value) break
        const length = value & 15
        if (length > 10 || (!length && value !== 240)) return false
        coefficient += (value >> 4) + 1
        if (coefficient > 64) return false
        for (let i = 0; i < length; i++) bit()
      }
    }
  }
  const padding = (1 << bits) - 1
  return offset === data.length - 2 && (byte & padding) === padding
}
