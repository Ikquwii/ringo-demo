import { parseChoices, parseShiba } from "./shibaParser"
import { registryKey } from "./registryKey.mjs"
import { origin, pedigreeUrl, picturePath, sourceId } from "./sourcePhotos"
import { otherPortrait } from "./extra"
import ratings from "../../dog-index/rkf-20261225.json"
import catalog from "../../dog-index/cat86.json"
import { breedKey } from "./dogIdentity"
import { snapshot, aiko } from "./verifiedShiba"
import cards from "./findDogCards.json"
import duplicates from "./duplicates.json"
import { community } from "./community"
export { CommunityPhoto } from "./community"

const names = new Map<string, string>()
for (const [breed, dogs] of ratings.groups as [string, [string, number][]][]) {
  for (const [full, flags] of dogs) {
    const key = registryKey(breed) + "|" + registryKey(full)
    names.set(key, flags & 8 || names.has(key) ? "" : full)
  }
}

async function page(url: string) {
  const options = { redirect: "manual" as const, signal: AbortSignal.timeout(10000), headers: { Accept: "text/html, application/json" } }
  let response = await fetch(url, options)
  if (response.status >= 300 && response.status < 400) {
    const target = new URL(response.headers.get("location") || "", url)
    if (target.protocol !== "https:" || ![new URL(url).host, "shiba-pedigree.ru", "www.shiba-pedigree.ru"].includes(target.host)
      || target.pathname !== new URL(url).pathname || target.search !== new URL(url).search) {
      throw Error("Source redirect")
    }
    response = await fetch(target.href, options)
  }
  if (!response.ok || !response.body || !/text\/html|application\/json/.test(response.headers.get("content-type") || "")) {
    throw Error("Source unavailable " + response.status)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let html = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return html + decoder.decode()
    size += value.byteLength
    if (size > 600000) {
      await reader.cancel()
      throw Error("Page too large")
    }
    html += decoder.decode(value, { stream: true })
  }
}

const conflicts = new Set(catalog.map(([full, breed]) => breedKey(String(breed)) + "|" + registryKey(String(full))))
const knownPhotos = new Set([snapshot, aiko, ...cards]
  .filter(card => card.photos.length)
  .map(card => breedKey(card.breed) + "|" + registryKey(card.full)))

async function lookup(full: string, strict = false) {
  const search = new URL("/results.php", origin)
  search.searchParams.set("mode", "simple")
  search.searchParams.set("keyword", full)
  const ids = parseChoices(await page(search.href), full)
  if (strict && ids.length > 1) return { conflict: true }
  if (ids.length !== 1 || !sourceId.test(ids[0])) return null
  const html = await page(pedigreeUrl(ids[0]))
  const record = parseShiba(html, ids[0])
  if (strict && (!record || registryKey(record.full) !== registryKey(full))) throw Error("Source unavailable")
  if (!record || registryKey(record.full) !== registryKey(full)) return null
  const path = record.photos.find((photo, i) =>
    picturePath.test(photo) && html.includes('MyCopyright[' + i + '] = "";')
  )
  return path ? { full, id: record.id, path } : null
}

export default {
  async fetch(request: Request, env: { COMMUNITY: DurableObjectNamespace, OWNERSHIP_ADMIN?: string }, ctx: ExecutionContext) {
    const url = new URL(request.url)
    const caller = request.headers.get("Origin")
    if (caller && !["https://ikquwii.github.io", "http://127.0.0.1:4419"].includes(caller)) {
      return new Response(null, { status: 403 })
    }
    if (url.pathname === "/community" || url.pathname === "/ownership") {
      return community(request, env.COMMUNITY, async (breed, name, checkPhoto) => {
        const key = breed + "|" + name
        const full = names.get(key)
        if (full === undefined) return 404
        if (!full || conflicts.has(breedKey(breed) + "|" + name) || duplicates.includes(name)) return 409
        if (checkPhoto) {
          if (knownPhotos.has(key)) return 409
          const existing = breed === "СИБА" ? await lookup(full, true) : await otherPortrait(full, breed, page)
          if (existing) return 409
        }
        return 200
      }, env.OWNERSHIP_ADMIN)
    }
    const shiba = url.pathname === "/shiba"
    if ((!shiba && url.pathname !== "/portrait") || request.method !== "GET") return new Response(null, { status: 404 })
    const key = url.searchParams.get("name") ?? ""
    const breed = shiba ? "СИБА" : url.searchParams.get("breed") ?? ""
    const full = key.length <= 160 && breed.length <= 140 && names.get(breed + "|" + key)
    const headers = { "Access-Control-Allow-Origin": caller ?? "https://ikquwii.github.io", Vary: "Origin" }
    if (!full) return Response.json(null, { headers })
    const cacheKey = new Request(url.origin + url.pathname + "?name=" + encodeURIComponent(key) + "&breed=" + encodeURIComponent(breed) + "&v=3")
    const cached = await caches.default.match(cacheKey)
    if (cached) return Response.json(await cached.json(), { headers })
    try {
      const resultPhoto = shiba ? await lookup(full) : await otherPortrait(full, breed, page)
      const photo = resultPhoto && { full, ...resultPhoto }
      const result = Response.json(photo, { headers: { "Cache-Control": photo ? "public, max-age=86400" : "public, max-age=3600" } })
      ctx.waitUntil(caches.default.put(cacheKey, result.clone()))
      return Response.json(photo, { headers })
    } catch (error) {
      const status = error instanceof Error && error.message.startsWith("Source unavailable ") ? "source-http" : error instanceof Error && /timeout|abort/i.test(error.name + " " + error.message) ? "source-timeout" : error instanceof Error && /redirect/i.test(error.message) ? "source-redirect" : "source-network"
      return Response.json(null, { status: 503, headers: { ...headers, "X-Ringo-Status": status } })
    }
  },
}
