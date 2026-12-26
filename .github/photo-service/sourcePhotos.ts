import type { Dog } from "./model"
export const origin = "https://www.shiba-pedigree.ru"
export const picturePath = /^pics\/medium\/\d{1,10}\/med_[A-Za-z0-9_-]{1,80}\.(?:jpe?g|png|webp)$/i
export const sourceId = /^[1-9]\d{0,7}$/
export const pedigreeUrl = (id: string) => origin + "/details.php?id=" + id

export function sourcePicture(path?: string) {
  return path && picturePath.test(path) ? origin + "/" + path : ""
}
export function primaryPhoto(dog?: Dog) {
  return dog?.photos?.[0] || sourcePicture(dog?.referencePhoto && dog.pedigreeSource?.photos.includes(dog.referencePhoto) ? dog.referencePhoto : dog?.pedigreeSource?.photos?.[0])
}
