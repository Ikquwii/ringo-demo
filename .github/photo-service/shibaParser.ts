import { registryKey } from "./registryKey.mjs"

export type ShibaRecord = {
  id: string
  full: string
  breed: string
  birth: string
  sex: string
  color: string
  residence?: string
  height?: string
  weight?: string
  country: string
  kennel: string
  owner?: string
  breeder?: string
  father: string
  mother: string
  titles: string[]
  candidates: string[]
  tests: string[]
  photos: string[]
  siblings?: { id: string; full: string }[]
  children?: { id: string; full: string }[]
  ancestors: { id: string; full: string; slot: number }[]
  updated: string
}

const maxPage = 2_000_000
const fields = new Set([
  "Братья/сестры",
  "Потомство",
  "Кличка",
  "Отец",
  "Мать",
  "Пол",
  "Окрас",
  "Дата рождения",
  "Рожден/а в питомнике",
  "Страна рождения",
  "Страна проживания",
  "Рост",
  "Вес",
  "Заводчик",
  "Владелец",
  "Тесты и сертификаты",
  "Титулы",
])

function plain(value: string) {
  return value
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^<>]{0,1024}>/g, "")
    .replace(
      /&(?:nbsp|amp|quot|apos|#39);/gi,
      (entity) =>
        ({
          "&nbsp;": " ",
          "&amp;": "&",
          "&quot;": '"',
          "&apos;": "'",
          "&#39;": "'",
        })[entity.toLowerCase()] ?? "",
    )
    .trim()
}

function name(value: string) {
  const clean = plain(value).replace(/\s+/g, " ")
  if (!clean || clean.length > 200 || /[<>@]|https?:|www\./i.test(clean)) return ""
  if (/^(?:unknown|неизвест[а-я]*|нет данных|n\/?a|[?—-]+)$/i.test(clean)) return ""
  return registryKey(clean) ? clean : ""
}

function links(html: string) {
  const result: { id: string; full: string }[] = []
  for (const match of html.matchAll(/<a\b([^<>]{0,1024})>([^]{0,2048}?)<\/a\s*>/gi)) {
    const id = match[1].match(/\shref\s*=\s*["']\/?details\.php\?id=(\d{1,12})["']/i)?.[1]
    if (!id) continue
    const full = name(match[2].replace(/<i\b[^<>]{0,256}>[^<>]{0,80}<\/i>/gi, ""))
    if (full) result.push({ id, full })
  }
  return result
}

export function parseChoices(html: string, full: string): string[] {
  const key = registryKey(full)
  if (!key || html.length > maxPage) return []
  return [
    ...new Set(
      links(html)
        .filter((link) => registryKey(link.full) === key)
        .map((link) => link.id),
    ),
  ]
}

function date(value: string) {
  const match = value.match(/^(\d{1,2})\s+([a-zа-я]{3,10})\s+(\d{4})/i)
  if (!match) return ""
  const month = match[2].toLowerCase().slice(0, 3)
  const index = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(
    month,
  )
  const number =
    index < 0
      ? ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"].indexOf(month)
      : index
  if (number < 0) return ""
  const iso = match[3] + "-" + String(number + 1).padStart(2, "0") + "-" + match[1].padStart(2, "0")
  const parsed = new Date(iso)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(iso) ? iso : ""
}

const translations: Record<string, string> = {
  "JCH RUS": "Юный чемпион России",
  "JCH RKF": "Юный чемпион РКФ",
  "JCH CLUB RUS": "Юный чемпион клуба России",
  "JGCH RUS": "Юный гранд чемпион России",
  "JCH TURKEY": "Юный чемпион Турции",
  "JCH BELARUS": "Юный чемпион Беларуси",
  "JCH ARMENIA": "Юный чемпион Армении",
  "GJCH ARMENIA": "Юный гранд чемпион Армении",
  "JUNIOR INTER CHAMPION": "Юный интерчемпион",
  "CHAMPION OF RUSSIA": "Чемпион России",
  "GRAND CHAMPION OF RUSSIA": "Гранд чемпион России",
  "CHAMPION OF CLUB": "Чемпион клуба",
  "CHAMPION OF RKF": "Чемпион РКФ",
  "CHAMPION OF BELARUS": "Чемпион Беларуси",
  "GRAND CHAMPION OF BELARUS": "Гранд чемпион Беларуси",
  "CHAMPION OF ARMENIA": "Чемпион Армении",
  "GRAND CHAMPION OF ARMENIA": "Гранд чемпион Армении",
  "INTERCHAMPION CANDIDATE": "Кандидат в интерчемпионы",
}

function items(value: string) {
  return value
    .split(/[;\r\n]/)
    .map((item) => item.trim().replace(/\s+/g, " "))
    .filter((item) => item && item.length <= 120 && !/[<>@]|https?:|www\./i.test(item))
}

function pedigree(html: string, id: string, full: string) {
  const ancestors: ShibaRecord["ancestors"] = []
  const start = html.match(/<table\b[^<>]{0,512}\bid\s*=\s*["']?pedigree["'\s>]/i)
  if (!start || start.index === undefined) return ancestors
  const table = html.slice(start.index).split(/<\/table\s*>/i, 1)[0]
  const cells = table.split(/<td\b[^<>]{0,512}>/i).slice(1)
  const slots = [1]
  for (const cell of cells.slice(0, 31)) {
    const slot = slots.pop()!
    if (slot < 16) slots.push(slot * 2 + 1, slot * 2)
    const link = links(cell.split(/<\/td\s*>/i, 1)[0])[0]
    if (slot === 1 && link && (link.id !== id || registryKey(link.full) !== registryKey(full))) return []
    if (slot !== 1 && link && link.id !== id) ancestors.push({ ...link, slot })
  }
  return ancestors.sort((a, b) => a.slot - b.slot)
}

export function parseShiba(html: string, id: string): ShibaRecord | null {
  if (html.length > maxPage || !/^\d{1,12}$/.test(id)) return null
  const page = html.split(/<table\b[^<>]{0,512}\bid\s*=\s*["']?pedigree["'\s>]/i, 1)[0]
  // Some records wrap the sibling value in a nested row.
  const table = page.replace(/(Братья\/сестры:\s*<\/strong>\s*<\/td>)\s*<tr>/gi, "$1")
  const data = new Map<string, string>()
  for (const row of table.split(/<tr\b[^<>]{0,512}>/i)) {
    const cells = row.split(/<td\b[^<>]{0,512}>/i)
    if (cells.length < 3) continue
    const label = plain(cells[1].split(/<\/td\s*>/i, 1)[0]).replace(/\s*:\s*$/, "")
    if (fields.has(label) && !data.has(label))
      data.set(
        label,
        cells[2]
          .split(/<\/td\s*>/i, 1)[0]
          .slice(0, label === "Потомство" || label === "Братья/сестры" ? 24000 : 4096),
      )
  }
  const get = (field: string) => plain(data.get(field) ?? "")
  const full = name(data.get("Кличка") ?? "")
  if (!full) return null
  const photos: string[] = []
  for (const match of page.matchAll(
    /\bMyImages\[\d{1,5}\]\s*=\s*["'](pics\/medium\/\d{1,12}\/med_[a-z0-9_-]{1,64}\.jpe?g)["']/gi,
  )) {
    if (!photos.includes(match[1])) photos.push(match[1])
    if (photos.length === 3) break
  }
  const titles: string[] = []
  const candidates: string[] = []
  for (const item of items(get("Титулы"))) {
    const group = /candidate|кандидат/i.test(item) ? candidates : titles
    group.push(translations[item.toUpperCase()] ?? item)
  }
  const person = (key: string) => {
    const value = name(data.get(key) || "")
    return /^[\p{L}\p{M} .’'\-]{2,100}$/u.test(value) ? value : ""
  }
  const owner = person("Владелец")
  const breeder = person("Заводчик")
  const sex = get("Пол").toLowerCase()
  const color = get("Окрас")
  const country = get("Страна рождения")
  const residence = name(data.get("Страна проживания") || "")
  const height = get("Рост").match(/^(\d{1,3}(?:[.,]\d+)?)\s*(?:см|cm)\.?$/i)?.[1]
  const weight = get("Вес").match(/^(\d{1,3}(?:[.,]\d+)?)\s*(?:кг|kg)\.?$/i)?.[1]
  const updated = page.match(/Дата последнего изменения:\s*<i>([^<>]{1,64})<\/i>/i)?.[1] ?? ""
  return {
    id,
    full,
    breed: "Сиба",
    birth: date(get("Дата рождения")),
    sex: sex === "female" ? "Сука" : sex === "male" ? "Кобель" : "",
    color: /^red$/i.test(color) ? "Рыжий" : name(color),
    ...(residence ? { residence: /^russia$/i.test(residence) ? "Россия" : residence } : {}),
    ...(height ? { height } : {}),
    ...(weight ? { weight } : {}),
    country: /^russia$/i.test(country) ? "Россия" : name(country),
    kennel: name(data.get("Рожден/а в питомнике") ?? ""),
    ...(owner ? { owner } : {}),
    ...(breeder ? { breeder } : {}),
    father: name(data.get("Отец") ?? ""),
    mother: name(data.get("Мать") ?? ""),
    titles,
    candidates,
    tests: items(get("Тесты и сертификаты")),
    photos,
    siblings: links(data.get("Братья/сестры") || "")
      .filter((r) => r.id !== id)
      .slice(0, 100),
    children: links(data.get("Потомство") || "")
      .filter((r) => r.id !== id)
      .slice(0, 100),
    ancestors: pedigree(html, id, full),
    updated: date(updated),
  }
}
