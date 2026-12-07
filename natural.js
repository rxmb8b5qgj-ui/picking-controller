// Tri « naturel » des emplacements : A-02 avant A-10, 01-B-2 avant 01-B-12.
// Miroir de picking_hmi/core/natural_sort.py (test croisé côté Python) : l'IHM et le
// téléphone affichent les lignes dans le même ordre. Les nombres passent avant le texte,
// sont comparés par valeur (sans limite de longueur), le texte sans tenir compte de la casse.

export function naturalKey(text) {
  const key = [];
  String(text ?? "").trim().toLowerCase().split(/(\d+)/).forEach((part, index) => {
    if (index % 2) key.push([0, part.replace(/^0+(?=\d)/, ""), part.length]);
    else if (part) key.push([1, part, 0]);
  });
  return key;
}

function compareParts(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[0] === 0) {
    if (a[1].length !== b[1].length) return a[1].length - b[1].length; // plus de chiffres = plus grand
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return a[2] - b[2]; // à valeur égale, « 2 » avant « 02 »
  }
  return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
}

export function naturalCompare(x, y) {
  const a = naturalKey(x);
  const b = naturalKey(y);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = compareParts(a[i], b[i]);
    if (order) return order;
  }
  return a.length - b.length;
}

/** Lignes d'une commande dans l'ordre du parcours : emplacement, puis référence. */
export function sortByLocation(references) {
  return [...references].sort((r1, r2) => naturalCompare(r1.location, r2.location)
    || naturalCompare(r1.reference_number, r2.reference_number));
}
