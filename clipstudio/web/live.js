(() => {
if (new URLSearchParams(location.search).get("mode") !== "live") return;
const get = (id) => document.getElementById(id);
const form = get("live-form");
const start = get("start-live");
const stop = get("stop-live");
const mark = get("mark-live");
const assemble = get("assemble-live");
const pending = new Set(["queued", "downloading", "transcribing", "selecting", "topics", "rendering"]);
const captureStages = new Set(["connecting", "recording", "stopping"]);
const liveSessionKey = "clipstudio.live.session";
let current;

function timecode(seconds) {
  const whole = Math.floor(seconds);
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60]
    .map((part) => String(part).padStart(2, "0")).join(":");
}

async function request(url, data) {
  const response = await fetch(url, data === undefined ? {} :
    { method: "POST", headers: { "X-Clip-Studio": "1" }, body: data });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Ошибка сервера (${response.status})`);
  return result;
}

function notice(message, error = false) {
  const status = get("live-status");
  status.hidden = false;
  status.textContent = message;
  status.classList.toggle("error", error);
}

function link(url, label) {
  const element = document.createElement("a");
  element.href = url;
  element.textContent = label;
  return element;
}

function draw(state) {
  get("live-title").textContent = state.title;
  notice(state.message, state.stage === "failed");
  assemble.hidden = !state.can_assemble;
  const queued = state.windows.filter((item) => item.stage === "queued").length;
  const processing = state.windows.filter((item) => item.stage !== "queued" && pending.has(item.stage)).length;
  const done = state.windows.filter((item) => item.stage === "complete").length;
  const failed = state.windows.filter((item) => item.stage === "failed").length;
  const queue = get("live-queue");
  queue.hidden = false;
  const summary = `В очереди: ${queued} · Обрабатываются: ${processing} · Готовы: ${done} · Ошибки: ${failed}`;
  if (queue.textContent !== summary) queue.textContent = summary;
  get("live-windows").replaceChildren(...state.windows.map((window, index) => {
    const section = document.createElement("section");
    section.className = "live-window";
    const name = document.createElement("h3");
    const range = window.start == null ? "" : ` · ${timecode(window.start)}–${timecode(window.end)}`;
    name.textContent = `Интервал ${index + 1}${range}${window.marked ? " · Отмечен" : ""}`;
    const status = document.createElement("p");
    status.className = "note";
    status.textContent = window.message;
    section.append(name, status, link(`/#${window.id}`, window.record_only ? "Открыть интервал" : "Темы и стенограмма"));
    const clips = document.createElement("ul");
    window.clips.forEach((clip, number) => {
      const item = document.createElement("li");
      item.append(link(`/editor/${window.id}/${number + 1}`, clip.title));
      const detail = document.createElement("p");
      detail.className = "note";
      detail.textContent = `${clip.score ? `Оценка ${clip.score}/100 · ` : ""}${clip.reason}`;
      item.append(detail);
      clips.append(item);
    });
    if (clips.children.length) section.append(clips);
    return section;
  }));
}

async function history(openActive = false) {
  const nav = get("live-history");
  try {
    const sessions = await request("/api/live");
    nav.replaceChildren(...sessions.map((session) => {
      const date = new Date(session.created * 1000).toLocaleDateString("ru-RU");
      const detail = captureStages.has(session.stage) ? "Идёт запись" :
        session.stage === "failed" ? "Прервано" : "Готово";
      const entry = link(`#${session.id}`, `${session.title} · ${date} · ${detail}`);
      entry.addEventListener("click", () => sessionStorage.setItem(liveSessionKey, session.id));
      return entry;
    }));
    if (!sessions.length) nav.textContent = "Эфиров пока нет.";
    if (openActive && !location.hash) {
      const active = sessions.find((session) => captureStages.has(session.stage));
      const last = sessions.find((session) => session.id === sessionStorage.getItem(liveSessionKey));
      if (active || last) location.hash = (active || last).id;
    }
  } catch {
    nav.textContent = "История недоступна.";
  }
}

async function watch(id) {
  current = id;
  sessionStorage.setItem(liveSessionKey, id);
  start.disabled = true;
  stop.hidden = mark.hidden = assemble.hidden = true;
  try {
    while (current === id) {
      const state = await request(`/api/live/${id}`);
      if (current !== id) return;
      draw(state);
      const recording = captureStages.has(state.stage);
      stop.hidden = !recording;
      stop.disabled = state.stage === "stopping";
      mark.hidden = state.stage !== "recording";
      mark.disabled = state.marker_pending;
      mark.textContent = state.marker_pending ? "Интервал отмечен" : "Пометить текущий интервал";
      start.disabled = recording;
      if (!recording && !state.windows.some((window) => pending.has(window.stage))) {
        history();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  } catch (error) {
    if (current !== id) return;
    notice(error.message, true);
    start.disabled = false;
  }
}

form.onsubmit = async (event) => {
  event.preventDefault();
  const link = get("video-url");
  const address = link.value.trim();
  if (!address || !link.reportValidity()) {
    notice("Вставьте ссылку на эфир.", true);
    link.focus();
    return;
  }
  start.disabled = true;
  try {
    const data = new FormData(form);
    data.set("url", address);
    const result = await request("/api/live", data);
    location.hash = result.id;
    form.elements.key.value = "";
    history();
  } catch (error) {
    notice(error.message, true);
    start.disabled = false;
  }
};
stop.onclick = async () => {
  stop.disabled = true;
  try { await request(`/api/live/${current}/stop`, null); }
  catch (error) { notice(error.message, true); stop.disabled = false; }
};
mark.onclick = async () => {
  mark.disabled = true;
  try { await request(`/api/live/${current}/mark`, null); }
  catch (error) { notice(error.message, true); mark.disabled = false; }
};
assemble.onclick = async () => {
  assemble.disabled = true;
  try {
    const result = await request(`/api/live/${current}/recording`, null);
    location.href = `/#${result.id}`;
  } catch (error) {
    notice(error.message, true);
    assemble.disabled = false;
  }
};
let cloudTranscription = false;
form.elements.provider.onchange = () => {
  const mode = form.elements.provider.value;
  get("live-key-label").hidden = mode === "record" || (mode === "ollama" && !cloudTranscription);
  get("live-audio-note").hidden = mode === "record" || !cloudTranscription;
};
fetch("/api/config").then((response) => response.json()).then((config) => {
  cloudTranscription = config.cloud_transcription;
  form.elements.provider.onchange();
}).catch(() => {});
function resumeFromAddress() {
  const saved = location.hash.slice(1);
  if (/^[a-f0-9-]{36}$/.test(saved) && saved !== current) watch(saved);
}
window.addEventListener("hashchange", resumeFromAddress);
resumeFromAddress();
history(true);
})();
