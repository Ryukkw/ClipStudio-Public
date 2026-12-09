const form = document.getElementById("server-settings");
const status = document.getElementById("settings-status");
const button = document.getElementById("settings-save");

function show(message, error = false) {
  status.hidden = !message;
  status.textContent = message;
  status.classList.toggle("error", error);
}

function fill(config) {
  for (const [key, value] of Object.entries(config.values)) form.elements[key].value = value;
  const key = form.elements.OPENROUTER_API_KEY;
  key.value = "";
  key.placeholder = config.has_key ? "Введите новый ключ, если нужно заменить" : "Введите API-ключ";
  document.getElementById("settings-key-state").textContent = config.has_key ? "Ключ настроен." : "Ключ пока не настроен.";
  form.hidden = false;
}

async function read(options) {
  const response = await fetch("/api/settings", options);
  if (response.status === 404) {
    if (["127.0.0.1", "localhost"].includes(location.hostname) && location.port === "8765") {
      location.replace(`http://${location.hostname}:8766/settings`);
      throw new Error("Открываем настройки обновлённой студии…");
    }
    throw new Error("Эта версия сервера не поддерживает настройки из браузера.");
  }
  const config = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(config.error || "Не удалось загрузить настройки.");
  return config;
}

form.onsubmit = async (event) => {
  event.preventDefault();
  button.disabled = true;
  const payload = Object.fromEntries(new FormData(form));
  for (const field of form.querySelectorAll('input[type="number"]')) {
    payload[field.name] = field.value === "" ? "" : field.valueAsNumber;
  }
  try {
    const config = await read({
      method: "POST", headers: { "X-Clip-Studio": "1", "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    fill(config);
    show(config.restart_required ? "Настройки сохранены. Перезапустите сервер, чтобы применить новые лимиты." : "Настройки сохранены.");
  } catch (error) {
    show(error.message, true);
  } finally {
    button.disabled = false;
  }
};

read().then((config) => {
  fill(config);
  show(config.restart_required ? "Новые лимиты сохранены и ожидают перезапуска." : "");
}).catch((error) => show(error.message, true));
