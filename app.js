// Contrôleur téléphone de l'IHM picking (Chrome Android + Web Bluetooth + ProGlove).
//
// Mode normal : la commande vient de l'IHM (mission .xlsx sur clé USB, message ORDER_LOAD) ;
// l'opérateur prélève dans l'ordre qu'il veut en scannant avec le ProGlove (mode clavier) :
//   1. l'EMPLACEMENT -> la ligne correspondante est mise en évidence ;
//   2. l'ARTICLE     -> vérifié, puis SELECT_REF (via « scan ») : l'IHM bascule dessus.
// L'IHM renvoie REF_VALIDATED (validation à l'IHM, ou automatique si quantité ≤ 2).
// Mode démo : commandes d'exemple ou aléatoires envoyées par le téléphone (ORDER_INIT),
// sélection d'une ligne d'un simple appui. L'IHM fait foi : STATE resynchronise la liste.
import {
  FrameAssembler, MessageEncoder, PROTOCOL_VERSION, RX_UUID, SERVICE_UUID, TX_UUID,
} from "./protocol.js";
import { SAMPLE_ORDERS, generateRandomOrder } from "./orders.js";
import { sortByLocation } from "./natural.js";
import { HidScanner, ScanFlow } from "./scan.js";

const DEMO_ORDER_KEY = "picking-controller/order";
const MODE_KEY = "picking-controller/mode";
const SELECT_TIMEOUT_MS = 4000;
const ORDER_TIMEOUT_MS = 8000;
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 10000];
const AUTO_VALIDATE_MAX_QTY = 2; // même seuil que l'IHM (config.AUTO_VALIDATE_MAX_QTY)

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const expectedName = sanitizeName(params.get("device"));

const state = {
  link: "idle", // idle | connecting | connected | reconnecting
  device: null,
  rx: null,
  tx: null,
  useWriteWithoutResponse: true,
  manualDisconnect: false,
  reconnectAttempt: 0,
  mode: loadMode(), // "ihm" (commande de l'IHM, scans) | "demo"
  order: null, // { order_number, references, source, label }
  sync: "none", // none | waiting | local | sending | synced | error
  syncDetail: "",
  validated: new Set(),
  active: null,
  pending: new Map(), // référence -> minuterie de SELECT_REF sans réponse
  scan: { tone: "idle", title: "Scannez un emplacement", detail: "", last: "" },
};
if (state.mode === "demo") state.order = loadDemoOrder();

const encoder = new MessageEncoder();
const assembler = new FrameAssembler();
const flow = new ScanFlow();
const scanner = new HidScanner({ onScan: ({ alternatives }) => onScan(alternatives) });
let writeChain = Promise.resolve();
let orderTimer = null;
let reconnectTimer = null;

// ------------------------------------------------------------------- démarrage
function init() {
  $("device-name").textContent = expectedName || "Toute IHM picking";
  $("device-name-inline").textContent = expectedName || "l'IHM affichée à l'écran (PICK-…)";
  $("connect-btn").addEventListener("click", connect); // geste utilisateur exigé par Chrome
  $("disconnect-btn").addEventListener("click", disconnect);
  $("change-order-btn").addEventListener("click", () => $("order-sheet").showModal());
  $("random-btn").addEventListener("click", () => chooseDemoOrder(generateRandomOrder()));
  $("resend-btn").addEventListener("click", () => (state.mode === "demo" ? sendOrder() : sendHello()));
  $("demo-toggle").addEventListener("change", (e) => setMode(e.target.checked ? "demo" : "ihm"));
  $("scan-cancel").addEventListener("click", cancelScan);
  $("manual-scan").addEventListener("submit", (event) => {
    event.preventDefault();
    const input = $("manual-input");
    if (input.value.trim()) onScan([input.value.trim()]);
    input.value = "";
  });
  $("toast").addEventListener("click", () => ($("toast").hidden = true));
  // ProGlove en mode clavier : écoute globale, aucun champ actif -> pas de clavier virtuel.
  window.addEventListener("keydown", onKeydown, true);
  renderSamples();
  checkEnvironment();
  render();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch((e) => log(`hors ligne indisponible : ${e.message}`));
  }
}

function onKeydown(event) {
  const target = event.target;
  if (target?.tagName === "INPUT" || target?.tagName === "TEXTAREA" || target?.isContentEditable) return;
  const consumed = scanner.handle(event);
  // Une Entrée du scanner ne doit jamais « cliquer » le dernier bouton touché.
  if (consumed || (event.key === "Enter" && target?.tagName === "BUTTON")) {
    event.preventDefault();
    event.stopPropagation();
  }
}

function checkEnvironment() {
  let problem = "";
  if (!window.isSecureContext) {
    problem = "Page non sécurisée : Web Bluetooth exige une adresse https:// (voir README).";
  } else if (!navigator.bluetooth) {
    problem = "Web Bluetooth indisponible : ouvrez cette page dans Google Chrome sur Android.";
  }
  if (problem) {
    showBanner(problem);
    $("connect-btn").disabled = true;
    return;
  }
  navigator.bluetooth.getAvailability?.().then((ok) => {
    if (!ok) showBanner("Bluetooth désactivé ou absent : activez-le dans les réglages rapides.");
  });
}

// ------------------------------------------------------------------- connexion
async function connect() {
  if (state.link === "connecting") return;
  unlockAudio(); // geste utilisateur : autorise les bips de scan
  hideBanner();
  const filters = [{ services: [SERVICE_UUID] }];
  if (expectedName) filters.unshift({ name: expectedName });
  let device;
  try {
    device = await navigator.bluetooth.requestDevice({ filters, optionalServices: [SERVICE_UUID] });
  } catch (error) {
    if (error.name === "NotFoundError") toast("Aucun appareil choisi.", "warn");
    else toast(`Bluetooth : ${error.message}`, "error");
    return;
  }
  if (state.device && state.device !== device) forgetDevice();
  state.device = device;
  state.manualDisconnect = false;
  device.addEventListener("gattserverdisconnected", onDisconnected);
  if (expectedName && device.name && device.name !== expectedName) {
    $("name-warning").textContent =
      `Attention : connecté à ${device.name}, le QR code indiquait ${expectedName}.`;
    $("name-warning").hidden = false;
  } else {
    $("name-warning").hidden = true;
  }
  await openLink();
}

async function openLink() {
  setLink(state.reconnectAttempt ? "reconnecting" : "connecting");
  try {
    const server = await state.device.gatt.connect();
    const service = await server.getPrimaryService(SERVICE_UUID);
    state.rx = await service.getCharacteristic(RX_UUID);
    const tx = await service.getCharacteristic(TX_UUID);
    if (tx !== state.tx) {
      tx.addEventListener("characteristicvaluechanged", onNotification);
      state.tx = tx;
    }
    state.useWriteWithoutResponse = Boolean(state.rx.properties.writeWithoutResponse);
    assembler.reset();
    writeChain = Promise.resolve();
    await tx.startNotifications(); // avant HELLO : la réponse STATE ne doit pas être perdue
    state.reconnectAttempt = 0;
    setLink("connected");
    log(`connecté à ${state.device.name || "l'IHM"}`);
    // L'IHM répond ORDER_LOAD (si elle a une commande) puis STATE ; le mode démo décide
    // à réception de STATE s'il faut envoyer sa propre commande (handleMessage).
    await send({ type: "HELLO", v: PROTOCOL_VERSION, client: "chrome-controller" });
  } catch (error) {
    log(`connexion échouée : ${error.message}`);
    if (state.link === "connecting") {
      // Tout premier essai : pas de boucle de reconnexion (mauvais appareil, IHM éteinte…).
      state.manualDisconnect = true;
      if (state.device?.gatt.connected) state.device.gatt.disconnect();
      setLink("idle");
      toast(`Connexion impossible : ${error.message}`, "error");
      return;
    }
    if (state.device?.gatt.connected) state.device.gatt.disconnect(); // -> onDisconnected -> nouvel essai
    else scheduleReconnect();
  }
}

function onDisconnected() {
  clearPending();
  clearTimeout(orderTimer);
  if (state.sync === "sending") setSync("local");
  else if (state.sync === "synced" || state.sync === "waiting") setSync(state.mode === "demo" ? "local" : "none");
  if (state.manualDisconnect) {
    setLink("idle");
    log("déconnecté");
    return;
  }
  log("liaison perdue");
  scheduleReconnect();
}

function scheduleReconnect() {
  if (state.manualDisconnect || !state.device) {
    setLink("idle");
    return;
  }
  const delay = RECONNECT_DELAYS_MS[Math.min(state.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
  state.reconnectAttempt += 1;
  setLink("reconnecting");
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    if (!state.manualDisconnect && state.device) openLink();
  }, delay);
}

async function disconnect() {
  state.manualDisconnect = true;
  clearTimeout(reconnectTimer);
  if (state.device?.gatt.connected) {
    try {
      await send({ type: "BYE" }); // l'IHM sait tout de suite que c'est volontaire
    } catch { /* la déconnexion suit de toute façon */ }
    state.device.gatt.disconnect();
  } else {
    setLink("idle");
  }
}

function forgetDevice() {
  state.device?.removeEventListener("gattserverdisconnected", onDisconnected);
  if (state.device?.gatt.connected) state.device.gatt.disconnect();
  state.tx = null;
}

// ----------------------------------------------------------------- émission
function send(message) {
  if (state.link !== "connected" || !state.rx) return Promise.reject(new Error("téléphone non connecté"));
  const frames = encoder.encode(message);
  const job = writeChain.then(async () => {
    for (const frame of frames) await writeFrame(frame);
  });
  writeChain = job.catch(() => {});
  log(`→ ${describe(message)} (${frames.length} trame${frames.length > 1 ? "s" : ""})`);
  return job;
}

async function writeFrame(frame) {
  for (let attempt = 0; ; attempt++) {
    try {
      if (state.useWriteWithoutResponse) await state.rx.writeValueWithoutResponse(frame);
      else await state.rx.writeValueWithResponse(frame);
      return;
    } catch (error) {
      // Pile Bluetooth occupée : on réessaie la même trame (l'IHM ignore un doublon).
      if (attempt >= 3 || !state.device?.gatt.connected) throw error;
      await new Promise((resolve) => setTimeout(resolve, 60 * (attempt + 1)));
    }
  }
}

async function sendHello() {
  if (state.link !== "connected") return;
  setSync("waiting");
  await send({ type: "HELLO", v: PROTOCOL_VERSION, client: "chrome-controller" }).catch(() => {});
}

async function sendOrder() {
  if (state.mode !== "demo" || !state.order || state.link !== "connected") return;
  setSync("sending");
  clearTimeout(orderTimer);
  orderTimer = setTimeout(() => setSync("error", "pas d'accusé de réception de l'IHM"), ORDER_TIMEOUT_MS);
  const { order_number: orderNumber, references } = state.order;
  try {
    await send({ type: "ORDER_INIT", order_number: orderNumber, references });
  } catch (error) {
    clearTimeout(orderTimer);
    setSync("error", error.message);
  }
}

/** SELECT_REF : après un double scan vérifié (via « scan »), ou un appui en mode démo. */
async function selectReference(reference, scanLocation = null) {
  if (state.link !== "connected") return toast("Connectez d'abord le téléphone à l'IHM.", "warn");
  if (state.sync !== "synced") return toast("La commande n'est pas encore synchronisée avec l'IHM.", "warn");
  if (state.validated.has(reference)) return toast(`${reference} est déjà validée.`, "warn");
  if (state.pending.has(reference)) return;
  state.pending.set(reference, setTimeout(() => {
    state.pending.delete(reference);
    render();
    toast(`Pas de réponse de l'IHM pour ${reference}. Rescannez l'article.`, "error");
  }, SELECT_TIMEOUT_MS));
  render();
  const message = { type: "SELECT_REF", order_number: state.order.order_number, reference_number: reference };
  if (scanLocation) Object.assign(message, { location: scanLocation, via: "scan" });
  try {
    await send(message);
  } catch (error) {
    settlePending(reference);
    render();
    toast(`Envoi impossible : ${error.message}`, "error");
  }
}

// ------------------------------------------------------------------- scans
function onScan(alternatives) {
  const shown = alternatives[0];
  if (!state.order) return scanFeedback("error", shown, "Aucune commande", "Attendez la commande de l'IHM.");
  if (flow.step === "reference" && !canSelect()) {
    return scanFeedback("error", shown, "Pas de liaison avec l'IHM",
      `Reconnectez le téléphone, puis rescannez l'article (emplacement ${flow.location} gardé).`);
  }
  const lines = sortedReferences().map((r) => ({ ...r, done: state.validated.has(r.reference_number) }));
  const result = flow.scan(alternatives, lines);
  switch (result.kind) {
    case "location-ok": {
      const expected = result.candidates.join(" ou ");
      scanFeedback("ok", result.code, `Emplacement ${result.location} ✓`, `Scannez l'article ${expected}`);
      requestAnimationFrame(() => document.querySelector(`[data-ref="${cssEscape(result.candidates[0])}"]`)
        ?.scrollIntoView({ block: "center", behavior: "smooth" }));
      break;
    }
    case "location-done":
      scanFeedback("error", result.code, "Déjà prélevé", `L'emplacement ${result.location} est déjà validé.`);
      break;
    case "location-unknown":
      scanFeedback("error", result.code, "Emplacement absent de la commande",
        `${result.code} n'est pas un emplacement de la commande ${state.order.order_number}.`);
      break;
    case "location-expected":
      scanFeedback("error", result.code, "Scannez d'abord l'emplacement",
        `${result.code} est un article : commencez par l'étiquette de l'emplacement.`);
      break;
    case "reference-wrong":
      scanFeedback("error", result.code, "Mauvais article pour cet emplacement",
        `${result.location} attend ${result.candidates.join(" ou ")}. Mauvais bac ? « Annuler ».`);
      break;
    case "reference-ok": {
      const line = state.order.references.find((r) => r.reference_number === result.reference);
      const small = line.quantity_to_pick <= AUTO_VALIDATE_MAX_QTY;
      scanFeedback("ok", result.code, `Article ${result.reference} ✓`,
        small ? `Prenez ${line.quantity_to_pick} pièce${line.quantity_to_pick > 1 ? "s" : ""} — validée automatiquement`
          : `Comptez les ${line.quantity_to_pick} pièces sur l'IHM, puis validez`);
      selectReference(result.reference, result.location);
      break;
    }
    default:
      break;
  }
  render();
}

function cancelScan() {
  flow.reset();
  scanFeedback("idle", state.scan.last, "Scannez un emplacement", "Saisie annulée.");
  render();
}

function canSelect() {
  return state.link === "connected" && state.sync === "synced";
}

function scanFeedback(tone, code, title, detail) {
  state.scan = { tone, title, detail, last: code ?? "" };
  if (tone === "error") {
    beep("error");
    navigator.vibrate?.([120, 60, 120]);
  } else if (tone === "ok") {
    beep(flow.step === "reference" ? "next" : "ok");
    navigator.vibrate?.(40);
  }
}

let audio = null;
function unlockAudio() {
  try {
    audio ??= new AudioContext();
    audio.resume?.();
  } catch { /* pas de son : les vibrations et couleurs suffisent */ }
}

function beep(kind) {
  if (!audio) return;
  const tones = { ok: [[1320, 0.07]], next: [[990, 0.06], [1320, 0.08]], error: [[330, 0.16], [220, 0.22]] }[kind];
  let time = audio.currentTime;
  for (const [frequency, duration] of tones) {
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    oscillator.type = "square";
    oscillator.frequency.value = frequency;
    gain.gain.value = 0.06;
    oscillator.connect(gain).connect(audio.destination);
    oscillator.start(time);
    oscillator.stop(time + duration);
    time += duration + 0.03;
  }
}

// ---------------------------------------------------------------- réception
function onNotification(event) {
  const view = event.target.value;
  const frame = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  let message;
  try {
    message = assembler.feed(frame);
  } catch (error) {
    log(`trame rejetée : ${error.message}`);
    return;
  }
  if (message) handleMessage(message);
}

function handleMessage(message) {
  log(`← ${describe(message)}`);
  const sameOrder = state.order && message.order_number === state.order.order_number;
  switch (message.type) {
    case "ORDER_LOAD":
      onOrderLoad(message, sameOrder);
      break;
    case "STATE":
      onState(message, sameOrder);
      break;
    case "REF_SELECTED":
      if (sameOrder) {
        settlePending(message.reference_number);
        state.active = message.reference_number;
      }
      break;
    case "REF_VALIDATED":
      if (sameOrder) {
        settlePending(message.reference_number);
        state.validated.add(message.reference_number);
        flow.forget(message.reference_number);
        if (state.active === message.reference_number) state.active = null;
        navigator.vibrate?.([60, 40, 60]);
        const done = message.validated === message.total;
        toast(done ? `Commande ${message.order_number} terminée ✓`
          : `${message.reference_number} validée${message.by_scan ? " au scan" : ""} (${message.picked_qty}) ✓`, "ok");
      }
      break;
    case "ERROR":
      if (message.reference_number) settlePending(message.reference_number);
      if (message.code === "ORDER_INVALID") {
        clearTimeout(orderTimer);
        setSync("error", message.message);
      }
      toast(message.message || message.code, "error");
      break;
    default:
      log(`message ignoré : ${message.type}`);
  }
  render();
}

function onOrderLoad(message, sameOrder) {
  if (state.mode === "demo") {
    if (sameOrder) return; // l'IHM renvoie la commande démo qu'on lui a donnée
    if (message.source !== "usb") return; // autre commande non USB : STATE décidera (renvoi de la démo)
    setMode("ihm", { silent: true });
    toast("Commande de la clé USB reçue : mode démo désactivé.", "info");
  }
  const changed = !sameOrder;
  state.order = { order_number: message.order_number, references: message.references,
    source: message.source, label: message.label };
  if (changed) {
    state.validated = new Set();
    state.active = null;
    clearPending();
    flow.reset();
    state.scan = { tone: "idle", title: "Scannez un emplacement", detail: "", last: "" };
    toast(`Commande ${message.order_number} reçue (${message.references.length} lignes)`, "info");
  }
}

function onState(message, sameOrder) {
  if (state.mode === "demo") {
    if (sameOrder) syncFrom(message);
    else if (message.source !== "usb") sendOrder(); // l'IHM n'a pas notre commande démo
    return;
  }
  if (message.order_number === null) {
    state.order = null;
    flow.reset();
    setSync("waiting");
  } else if (sameOrder) {
    syncFrom(message);
  }
}

function syncFrom(message) {
  clearTimeout(orderTimer);
  state.validated = new Set(message.validated);
  state.active = message.active;
  setSync("synced");
}

function settlePending(reference) {
  clearTimeout(state.pending.get(reference));
  state.pending.delete(reference);
}

function clearPending() {
  for (const timer of state.pending.values()) clearTimeout(timer);
  state.pending.clear();
}

// --------------------------------------------------------------- mode démo
function setMode(mode, { silent = false } = {}) {
  if (mode === state.mode) return;
  state.mode = mode;
  saveMode(mode);
  state.order = mode === "demo" ? loadDemoOrder() : null;
  state.validated = new Set();
  state.active = null;
  clearPending();
  flow.reset();
  setSync(state.link === "connected" ? "waiting" : "none");
  if (!silent && state.link === "connected") sendHello(); // l'IHM renvoie sa commande, ou la démo part
  render();
}

function renderSamples() {
  const list = $("sample-list");
  list.replaceChildren();
  for (const order of SAMPLE_ORDERS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sample";
    const pieces = order.references.reduce((sum, r) => sum + r.quantity_to_pick, 0);
    button.append(span("sample-number", order.order_number),
      span("sample-detail", `${order.references.length} références · ${pieces} pièces · exemple IHM`));
    button.addEventListener("click", () => chooseDemoOrder(structuredClone(order)));
    list.append(button);
  }
}

function chooseDemoOrder(order) {
  const current = state.order;
  const inProgress = current && state.sync === "synced" && state.validated.size > 0
    && state.validated.size < current.references.length;
  if (inProgress && current.order_number !== order.order_number
      && !confirm(`La commande ${current.order_number} est en cours (${state.validated.size}/`
        + `${current.references.length}). La remplacer sur l'IHM ?`)) {
    return;
  }
  $("order-sheet").close();
  state.order = order;
  state.validated = new Set();
  state.active = null;
  clearPending();
  flow.reset();
  saveDemoOrder(order);
  setSync("local");
  toast(`Commande ${order.order_number} sélectionnée (${order.references.length} réf.)`, "info");
  if (state.link === "connected") sendOrder();
  render();
}

function loadMode() {
  try {
    return localStorage.getItem(MODE_KEY) === "demo" ? "demo" : "ihm";
  } catch {
    return "ihm";
  }
}

function saveMode(mode) {
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch { /* confort seulement */ }
}

function loadDemoOrder() {
  try {
    const raw = localStorage.getItem(DEMO_ORDER_KEY);
    if (raw) return JSON.parse(raw);
  } catch { /* stockage indisponible : on repart de l'exemple */ }
  return structuredClone(SAMPLE_ORDERS[0]);
}

function saveDemoOrder(order) {
  try {
    localStorage.setItem(DEMO_ORDER_KEY, JSON.stringify(order));
  } catch { /* confort seulement */ }
}

// ------------------------------------------------------------------ affichage
const LINK_TEXT = {
  idle: "Déconnecté", connecting: "Connexion…", connected: "Connecté", reconnecting: "Reconnexion…",
};

function setLink(link) {
  state.link = link;
  if (link === "connected" && state.sync === "none") state.sync = "waiting";
  if (link !== "connected" && state.sync === "waiting") state.sync = "none";
  render();
}

function setSync(sync, detail = "") {
  state.sync = sync;
  state.syncDetail = detail;
  render();
}

function sortedReferences() {
  return state.order ? sortByLocation(state.order.references) : [];
}

function render() {
  const connected = state.link === "connected";
  const demo = state.mode === "demo";
  const chip = $("link-chip");
  chip.dataset.state = state.link;
  chip.textContent = connected && state.device?.name ? state.device.name : LINK_TEXT[state.link];
  $("connect-btn").hidden = connected || state.link === "reconnecting";
  $("connect-btn").textContent = state.link === "connecting" ? "Connexion…" : "Connecter via Bluetooth";
  $("disconnect-btn").hidden = !(connected || state.link === "reconnecting");
  $("disconnect-btn").textContent = state.link === "reconnecting" ? "Arrêter la reconnexion" : "Déconnecter";
  $("connect-hint").hidden = connected;
  $("connect-card").dataset.state = state.link;

  const order = state.order;
  const total = order ? order.references.length : 0;
  const done = order ? order.references.filter((r) => state.validated.has(r.reference_number)).length : 0;
  $("order-number").textContent = order ? order.order_number : "—";
  $("order-source").textContent = demo ? "Démo · commande du téléphone"
    : order ? `Commande de l'IHM${order.label ? ` · ${order.label}` : ""}` : "Commande de l'IHM (clé USB)";
  $("order-count").textContent = `${done} / ${total}`;
  $("progress-fill").style.width = total ? `${(100 * done) / total}%` : "0";
  $("demo-toggle").checked = demo;
  $("change-order-btn").hidden = !demo;
  renderSync(connected);
  renderScan(order, total, done);

  const list = $("ref-list");
  list.replaceChildren(...sortedReferences().map(renderReference));
  $("list-hint").textContent = demo ? "Toucher = sélectionner" : "Scannez emplacement puis article";
  $("done-banner").hidden = !(total && done === total && state.sync === "synced");
}

function renderSync(connected) {
  const sync = $("order-sync");
  const texts = {
    none: "Connectez le téléphone à l'IHM",
    waiting: state.mode === "demo" ? "Synchronisation…" : "En attente d'une commande sur l'IHM (clé USB)",
    local: connected ? "Prête à envoyer" : "Sera envoyée à la connexion",
    sending: "Envoi à l'IHM…",
    synced: state.mode === "demo" ? "Reçue par l'IHM ✓" : "Synchronisée avec l'IHM ✓",
    error: `Non synchronisée : ${state.syncDetail}`,
  };
  sync.dataset.state = state.sync;
  sync.textContent = texts[state.sync];
  $("resend-btn").hidden = !(connected && state.sync === "error");
}

function renderScan(order, total, done) {
  const panel = $("scan-panel");
  panel.hidden = !order || (total > 0 && done === total);
  panel.dataset.step = flow.step;
  panel.dataset.tone = state.scan.tone;
  const prompt = flow.step === "reference"
    ? `Scannez l'article · ${flow.candidates.join(" ou ")}` : "Scannez un emplacement";
  $("scan-title").textContent = state.scan.tone === "idle" ? prompt : state.scan.title;
  $("scan-detail").textContent = state.scan.tone === "idle" ? (state.scan.detail || "ProGlove prêt")
    : state.scan.detail;
  // « Ensuite » seulement quand le titre ne dit pas déjà quoi faire (erreur, ou article accepté).
  const showNext = state.scan.tone === "error" || (state.scan.tone === "ok" && flow.step === "location");
  $("scan-next").textContent = showNext ? `Ensuite : ${prompt.toLowerCase()}` : "";
  $("scan-last").textContent = state.scan.last || "—";
  $("scan-cancel").hidden = flow.step !== "reference";
  for (const step of panel.querySelectorAll(".step")) {
    step.dataset.on = String((step.dataset.n === "1") === (flow.step === "location"));
  }
}

function renderReference(ref) {
  const reference = ref.reference_number;
  let status = "todo";
  if (state.validated.has(reference)) status = "done";
  else if (state.pending.has(reference)) status = "pending";
  else if (state.active === reference) status = "active";
  else if (flow.step === "reference" && flow.candidates.includes(reference)) status = "candidate";

  const item = document.createElement("li");
  const button = document.createElement("button");
  button.className = "ref";
  button.type = "button";
  button.dataset.state = status;
  button.dataset.ref = reference;
  button.disabled = status === "done";
  button.addEventListener("click", (event) => {
    event.currentTarget.blur(); // une Entrée du scanner ne doit pas re-cliquer ce bouton
    if (state.mode === "demo") selectReference(reference);
    else toast("Scannez l'étiquette de l'emplacement avec le ProGlove.", "info");
  });

  const main = document.createElement("div");
  main.className = "ref-main";
  main.append(span("loc", ref.location ?? "—"),
    span("ref-status", { todo: "À prélever", candidate: "Scannez l'article", pending: "Envoi…",
      active: "Sur l'IHM", done: "Validée ✓" }[status]));

  const meta = document.createElement("div");
  meta.className = "ref-meta";
  const qty = span("qty", "");
  qty.append(span("qty-value", String(ref.quantity_to_pick)), document.createTextNode(" à prélever"));
  meta.append(span("ref-number", reference), qty);
  if (ref.quantity_to_pick <= AUTO_VALIDATE_MAX_QTY) meta.append(span("auto", "auto"));
  if (ref.qty_per_grappe || ref.qty_per_box) {
    meta.append(span("pack", [ref.qty_per_grappe && `Grappe ${ref.qty_per_grappe}`,
      ref.qty_per_box && `Carton ${ref.qty_per_box}`].filter(Boolean).join(" · ")));
  }
  button.append(main, meta);
  item.append(button);
  return item;
}

function span(className, text) {
  const element = document.createElement("span");
  element.className = className;
  element.textContent = text;
  return element;
}

function cssEscape(text) {
  return window.CSS?.escape ? CSS.escape(text) : String(text).replace(/["\\]/g, "\\$&");
}

let toastTimer = null;
function toast(text, tone = "info") {
  const element = $("toast");
  element.textContent = text;
  element.dataset.tone = tone;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (element.hidden = true), tone === "error" ? 5000 : 2800);
}

function showBanner(text) {
  $("env-error").textContent = text;
  $("env-error").hidden = false;
}

function hideBanner() {
  $("env-error").hidden = true;
}

function log(text) {
  const element = $("log");
  const time = new Date().toLocaleTimeString("fr-FR");
  element.textContent = `${time} ${text}\n${element.textContent}`.slice(0, 6000);
}

function describe(message) {
  if (message.type === "ORDER_INIT" || message.type === "ORDER_LOAD") {
    return `${message.type} ${message.order_number} (${message.references.length} réf.)`;
  }
  const detail = message.reference_number ?? message.order_number ?? message.message ?? "";
  return `${message.type} ${detail ?? ""}`.trim();
}

function sanitizeName(raw) {
  if (!raw) return "";
  const name = raw.trim().slice(0, 32);
  return /^[\p{L}\p{N} ._-]+$/u.test(name) ? name : "";
}

// Accès pour les tests de bout en bout (aucun effet en usage normal).
window.__controller = { state, handleMessage, onScan, flow };

init(); // en dernier : toutes les constantes du module sont alors initialisées
