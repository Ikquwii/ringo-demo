import { registryKey } from "./registryKey.mjs"
import type { Dog } from "./model"
import type { ShibaRecord } from "./shibaParser"

export function breedKey(breed: string) {
  const name = registryKey(breed)
  return ["SHIBA", "SHIBAINU", "СИБАИНУ", "ШИБАИНУ", "ШИБА"].includes(name) ? "СИБА" : name
}
export const isShiba = (breed: string) => breedKey(breed) === "СИБА"
// Entry 1928, Russia 2023, cat86 p.127 matches the date of birth and both parents.
export const verifiedNames = [
  {
    breed: "СИБА",
    key: "BRIGHTRAYYUMIKOSMILE",
    other: "БРАЙТРЭЙЮМИКОСМАЙЛ",
    birth: "2022-10-16",
    sex: "Сука",
    sourceId: "80454",
  },
]
function canonical(name: string, breed: string) {
  const key = registryKey(name)
  return verifiedNames.find((d) => d.breed === breedKey(breed) && d.other === key)?.key || key
}
type Identity = Pick<Dog, "full" | "extra" | "pedigreeSource" | "breed">
export function dogNames(dog: Identity): string[] {
  // A second spelling must never merge two dogs' show histories.
  const key = canonical(dog.pedigreeSource?.full || dog.extra?.latin?.trim() || dog.full, dog.breed)
  return key.length >= 3 ? [key] : []
}
export function mismatch(dog: Dog, record: ShibaRecord) {
  if (dog.breed.trim() && !isShiba(dog.breed)) return "порода"
  const expected = registryKey(record.full)
  const primary = canonical(dog.full, record.breed)
  const latin = registryKey(dog.extra?.latin || "")
  if (latin && latin !== expected) return "кличка латиницей"
  if (primary && primary !== expected && (!latin || /[A-Z]/.test(primary))) return "кличка"
  if (dog.pedigreeSource && dog.pedigreeSource.id !== record.id) return "номер карточки"
  if (dog.birth && record.birth && dog.birth !== record.birth) return "дата рождения"
  if (dog.sex && record.sex && dog.sex !== record.sex) return "пол"
  if (dog.father && record.father && registryKey(dog.father) !== registryKey(record.father)) return "отец"
  if (dog.mother && record.mother && registryKey(dog.mother) !== registryKey(record.mother)) return "мать"
  return ""
}
