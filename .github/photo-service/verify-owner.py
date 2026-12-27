"""Approve a RINGO photo claim after checking the owner's live RKF account."""
import getpass
import json
from pathlib import Path
import re
import sys
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

KEY_FILE = Path.home() / ".config/ringo/ownership.key"
SERVICE = "https://ringo-dog-photos.sibhub.workers.dev/ownership"


def registry_key(value):
    text = unicodedata.normalize("NFKC", value).upper().replace("Ё", "Е")
    return "".join(char for char in text if char.isalnum())


def decide():
    if not KEY_FILE.is_file() or KEY_FILE.stat().st_mode & 0o077:
        sys.exit("Нет закрытого ключа администратора на этом компьютере.")
    secret = KEY_FILE.read_text().strip()
    if not re.fullmatch("[0-9a-f]{64}", secret):
        sys.exit("Проверьте ключ администратора.")
    print("Сверьте владельца в действующем личном кабинете РКФ, кличку, породу и номер.")
    print("Код заявки берите с экрана заявителя. Номер сам по себе не подтверждает права.")
    name = registry_key(input("Полная кличка из поиска RINGO: "))
    breed = registry_key(input("Порода из поиска RINGO: "))
    request = input("Код заявки: ").strip()
    kind = {"1": "pedigree", "2": "stamp"}.get(input("1 — родословная, 2 — клеймо: ").strip())
    number = getpass.getpass("Номер из проверенной карточки РКФ: ").strip()
    if not all([name, breed, request, kind, number]):
        sys.exit("Заполните все поля.")
    action = {"подтвердить": "approve", "отклонить": "reject"}.get(
        input("Введите «подтвердить» или «отклонить»: ").strip().lower()
    )
    if not action:
        sys.exit("Заявка не изменена.")
    url = SERVICE + "?" + urllib.parse.urlencode({"name": name, "breed": breed})
    body = json.dumps({"action": action, "requestId": request, "kind": kind, "number": number}).encode()
    message = urllib.request.Request(url, data=body, headers={
        "Authorization": "Bearer " + secret, "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(message, timeout=15) as result:
            status = json.load(result).get("status")
    except urllib.error.HTTPError as error:
        sys.exit({403: "Нет доступа администратора.", 409: "Заявка уже обработана или номер не совпал.",
                  404: "Карточка не найдена.", 400: "Проверьте формат заявки и номера."}.get(
                  error.code, "Сервер не подтвердил решение."))
    except (OSError, ValueError):
        sys.exit("Не удалось получить ответ сервера. Проверьте статус в RINGO.")
    print({"approved": "Владение подтверждено.", "rejected": "Заявка отклонена."}.get(status, "Проверьте статус в RINGO."))


if __name__ == "__main__":
    decide()
