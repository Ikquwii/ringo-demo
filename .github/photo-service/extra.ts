import { registryKey } from "./registryKey.mjs"
import best from "./best.json"
import duplicates from "./duplicates.json"

export type Portrait = { url: string; link: string }
type ReadPage = (url: string) => Promise<string>
const bestRoot = "https://bestrussian.dog"
const akitaRoot = "https://www.akitapedigree.com"
const collieRoot = "https://bc-db.ru"

function breedKey(value: string) {
  return registryKey(value)
    .replace(/^АКИТАИНУ$/, "АКИТА")
    .replace(/ДЛИННОШЕРСТНАЯ$/, "ДШ")
    .replace(/ГЛАДКОШЕРСТНАЯ$/, "ГШ")
    .replace(/ЖЕСТКОШЕРСТНАЯ$/, "ЖШ")
    .replace(/^(ПУДЕЛЬ(?:ТОЙ|МИНИАТЮРНЫЙ|МАЛЫЙ|БОЛЬШОЙ)).*$/, "$1")
}

async function bestPortrait(full: string, breed: string, page: ReadPage) {
  const key = registryKey(full)
  if (duplicates.includes(key)) return null
  let slug = (best as Record<string, string>)[key]
  if (!slug) {
    const html = await page(bestRoot + "/poisk/?search=" + encodeURIComponent(full))
    const links = Array.from(html.matchAll(/<a\b[^>]*href="https:\/\/bestrussian\.dog\/dogs\/([a-z0-9-]+)\/"[^>]*>([^<]{1,250})<\/a>/gi))
      .filter(match => registryKey(match[2]) === key)
    const choices = [...new Set(links.map(match => match[1]))]
    if (choices.length !== 1) return null
    slug = choices[0]
  }
  const link = bestRoot + "/dogs/" + slug + "/"
  const html = await page(link)
  const name = html.match(/class="card-pet-textbox"[^>]*>[\s\S]{0,300}?<h5>([^<]+)<\/h5>/i)?.[1]
  const kind = html.match(/Порода:\s*<span>([^<]+)<\/span>/i)?.[1]
  if (!kind || breedKey(kind) !== breedKey(breed)) return null
  const label = registryKey(kind)
  if (label.startsWith("ПУДЕЛЬ") && label !== breed && label !== breedKey(label) && breed !== breedKey(breed)) {
    return null
  }
  const heading = html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i)?.[1]?.split(" — ")[0]
  if (![name, heading].some(value => value && registryKey(value) === key)) return null
  const url = html.match(/<a\b[^>]*class="slider-card-pet-item"[^>]*href="(https:\/\/bestrussian\.dog\/wp-content\/uploads\/[\w./%-]+\.(?:jpg|jpeg|png|webp))"/i)?.[1]
    ?? html.match(/<a\b[^>]*href="(https:\/\/bestrussian\.dog\/wp-content\/uploads\/[\w./%-]+\.(?:jpg|jpeg|png|webp))"[^>]*class="slider-card-pet-item"/i)?.[1]
  return url ? { url, link } : null
}

async function akita(full: string, page: ReadPage) {
  const result = await page(akitaRoot + "/api/dog-search.php?q=" + encodeURIComponent(full))
  const matches = JSON.parse(result).filter((record: { name: string }) => registryKey(record.name) === registryKey(full))
  if (matches.length !== 1 || !/^\d{1,8}$/.test(String(matches[0].id))) return null
  const link = akitaRoot + "/details.php?id=" + matches[0].id
  const html = await page(link)
  const image = html.match(/<a\b[^>]*class="[^"]*\bmain-photo\b[^"]*"[^>]*>\s*<img\b[^>]*>/i)?.[0]
  if (!image || registryKey(image.match(/\balt="([^"]+)"/i)?.[1] ?? "") !== registryKey(full)) return null
  const path = image.match(/\bsrc="(\/pics\/medium\/\d+\/med_[\w-]+\.jpe?g)"/i)?.[1]
  return path ? { url: akitaRoot + path, link } : null
}

async function collie(full: string, page: ReadPage) {
  const html = await page(collieRoot + "/pets?fn=" + encodeURIComponent(full))
  const matches = Array.from(html.matchAll(/<a\b[^>]*class="pet-card__link"[^>]*>/gi))
    .filter(match => registryKey(match[0].match(/aria-label="([^"]+)"/i)?.[1] ?? "") === registryKey(full))
  if (matches.length !== 1) return null
  const path = matches[0][0].match(/href="(\/pets\/\d+)"/)?.[1]
  if (!path) return null
  const link = collieRoot + path
  const card = await page(link)
  const image = card.match(/<img\b[^>]*class="pet-gal__fg"[^>]*>/i)?.[0]
  if (!image || registryKey(image.match(/\balt="([^"]+)"/i)?.[1] ?? "") !== registryKey(full)) return null
  const url = image.match(/\bsrc="(https:\/\/media\.bc-db\.ru\/img\/[\w/-]+\.jpe?g)"/i)?.[1]
  return url ? { url, link } : null
}

async function saintBernard(full: string, breed: string, page: ReadPage) {
  const root = "https://base.senbernar.ru"
  const name = full.replace(/\s*\(KURZ\)$/i, "")
  const html = await page(root + "/search/?q=" + encodeURIComponent(name))
  const hits = Array.from(html.matchAll(/<a\b[^>]*href="(\/d\/([a-z0-9]+)\/)"[^>]*>[\s\S]{0,1000}?<span class="r-title">([\s\S]{1,250}?)<\/span>/gi))
    .filter(match => registryKey(match[3].replace(/<[^>]+>/g, "")) === registryKey(name))
  if (hits.length !== 1) return null
  const link = root + hits[0][1]
  const card = await page(link)
  const title = card.match(/<h1[^>]*>([^<]+)<\/h1>/i)?.[1]
  const coat = card.match(/class="kicker"[^>]*>([^<]+)<\//i)?.[1]
  if (!title || registryKey(title) !== registryKey(name) || !coat ||
    !(breed === "СЕНБЕРНАРКШ" ? /короткош[её]рст/i : /длиннош[её]рст/i).test(coat)) return null
  const url = card.match(/property="og:image"\s+content="(https:\/\/base\.senbernar\.ru\/media\/dogs\/[a-z0-9]+\/[\w-]+\.jpe?g)"/i)?.[1]
  return url?.includes("/dogs/" + hits[0][2] + "/") ? { url, link } : null
}

// Individual kennel and club pages with independently checked names and photo IDs.
const verified = [
  ["ЯПОНСКИЙХИН", "HIN SATORI EROS", "https://chin.spb.ru/keros.html", "https://chin.spb.ru/new2/637.jpg"],
  ["ВОСТОЧНОЕВРОПЕЙСКАЯОВЧАРКА", "ZEMLI PERMSKOY BRUSNIKA", "https://www.veorkf.ru/catalog/dog.php?screen=1&id=79950", "https://www.veorkf.ru/catalog/ph/79950-0.jpg"],
  ["МОПС", "GALAKTIKA MOPS REAL WINNER", "https://www.puginfo.ru/dog.php?id=2048&screen=1&userif=1", "https://www.puginfo.ru/showphoto.php?id=2048&n=0"],
  ["РУССКАЯЦВЕТНАЯБОЛОНКА", "BEST GUARD NAFANYA", "https://database.rustsvetbolonka-nkp.ru/dog.php?id=660&screen=1&userif=1", "https://database.rustsvetbolonka-nkp.ru/ph/660-0.jpg"],
]

export async function otherPortrait(full: string, breed: string, page: ReadPage) {
  const record = verified.find(([kind, name]) => kind === breed && name === full)
  if (record) return { link: record[2], url: record[3] }
  const lookup = breed === "АКИТА" ? akita : breed === "БОРДЕРКОЛЛИ" ? collie : undefined
  let failed = false
  try {
    const result = lookup ? await lookup(full, page)
      : breed === "СЕНБЕРНАРКШ" || breed === "СЕНБЕРНАРДШ" ? await saintBernard(full, breed, page)
      : null
    if (result) return result
  } catch {
    failed = true
  }
  const fallback = await bestPortrait(full, breed, page)
  if (!fallback && failed) throw Error("Source unavailable")
  return fallback
}
