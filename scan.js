// Scanner ProGlove en mode clavier (HID) et sélection d'une ligne par le scan de son emplacement.
//
// Le ProGlove « tape » le code-barres très vite puis Entrée. On écoute le clavier au niveau
// de la page, sans champ de saisie : le clavier virtuel d'Android ne s'ouvre jamais.
//
// Disposition du clavier : si le ProGlove émet en QWERTY et qu'Android croit à un AZERTY,
// « 1 » arrive en « & ». On reconstitue donc aussi le code depuis la touche physique
// (event.code, indépendant de la disposition) ; une lecture correspond si l'une des deux
// versions correspond.

/** Clé de comparaison tolérante : lettres et chiffres seulement, majuscules (« 10-15-31 » = « 101531 »). */
export function codeKey(text) {
  return String(text ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "");
}

export function sameCode(a, b) {
  const key = codeKey(a);
  return key !== "" && key === codeKey(b);
}

const US_SYMBOLS = {
  Minus: ["-", "_"], Equal: ["=", "+"], Period: [".", ">"], Comma: [",", "<"], Slash: ["/", "?"],
  Space: [" ", " "], Semicolon: [";", ":"], Quote: ["'", '"'], BracketLeft: ["[", "{"],
  BracketRight: ["]", "}"], Backslash: ["\\", "|"], Backquote: ["`", "~"],
  NumpadSubtract: ["-", "-"], NumpadDecimal: [".", "."], NumpadDivide: ["/", "/"], NumpadAdd: ["+", "+"],
};

/** Caractère qu'un clavier QWERTY (US) produirait pour cette touche physique. */
export function usCharFromCode(code, shift) {
  let match = /^Digit(\d)$/.exec(code);
  if (match) return shift ? ")!@#$%^&*("[Number(match[1])] : match[1];
  match = /^Numpad(\d)$/.exec(code);
  if (match) return match[1];
  match = /^Key([A-Z])$/.exec(code);
  if (match) return shift ? match[1] : match[1].toLowerCase();
  return US_SYMBOLS[code]?.[shift ? 1 : 0] ?? "";
}

export class HidScanner {
  /**
   * @param onScan   appelé avec { text, alternatives } à chaque code-barres complet
   * @param maxGapMs au-delà, la frappe n'est plus celle d'un scanner : on repart de zéro
   */
  constructor({ onScan, maxGapMs = 120, minLength = 3, now = () => performance.now() }) {
    Object.assign(this, { onScan, maxGapMs, minLength, now });
    this.reset();
  }

  reset() {
    this.typed = "";
    this.physical = "";
    this.last = -Infinity;
  }

  /** Traite un keydown ; true = touche consommée par le scanner (à ne pas laisser à la page). */
  handle(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return false;
    const time = this.now();
    const fresh = time - this.last <= this.maxGapMs;
    if (event.key === "Enter" || event.key === "Tab") {
      const { typed, physical } = this;
      this.reset();
      if (!fresh || typed.length < this.minLength) return typed.length > 0 && fresh;
      const alternatives = [...new Set([typed, physical].map((s) => s.trim()).filter(Boolean))];
      this.onScan({ text: alternatives[0], alternatives });
      return true;
    }
    if (event.key?.length !== 1) return false; // Maj, flèches… : ni consommées ni mémorisées
    if (!fresh) this.reset();
    this.typed += event.key;
    this.physical += usCharFromCode(event.code, event.shiftKey) || event.key;
    this.last = time;
    return true;
  }
}

/**
 * Un scan d'emplacement, dans l'ordre que l'opérateur veut : cherche, parmi les lignes non
 * validées, celle de cet emplacement (la première dans l'ordre d'affichage s'il y en a
 * plusieurs). Pas de second scan de l'article.
 * lines : [{ reference_number, location, done }] — déjà triées par emplacement.
 * Résultat : { kind: "match", code, location, reference }
 *          | { kind: "done", code, location }            emplacement déjà prélevé
 *          | { kind: "reference", code }                 un code article a été scanné
 *          | { kind: "unknown", code }                   emplacement absent de la commande
 */
export function matchLocation(alternatives, lines) {
  const codes = (Array.isArray(alternatives) ? alternatives : [alternatives]).filter(Boolean);
  for (const code of codes) {
    const here = lines.filter((line) => sameCode(line.location, code));
    if (!here.length) continue;
    const open = here.find((line) => !line.done);
    if (!open) return { kind: "done", code, location: here[0].location };
    return { kind: "match", code, location: open.location, reference: open.reference_number };
  }
  const isReference = codes.some((code) => lines.some((line) => sameCode(line.reference_number, code)));
  return { kind: isReference ? "reference" : "unknown", code: codes[0] };
}
