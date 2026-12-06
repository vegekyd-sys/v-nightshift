// A Worker that mistypes its card id must be told what it meant, from the
// cache this server already holds, never by walking the board. On V
// (2026-12-06 17:58) a /vds worker ran `operations reserve` with one hex digit
// of its card id wrong. The answer was a bare "card not found"; the agent spent
// minutes probing SQLite files and the Gateway and ended in a whole-board
// workboard.cards.list that froze production for 49 s.

export const MIN_CARD_ID_PREFIX = 8;
const MAX_SUGGESTIONS = 5;
const MAX_EDIT_DISTANCE = 2;

export const CARD_ID_ADVICE =
  'Copy the card id exactly from "Card id" in the Worker protocol of your instructions; do not retype it. ' +
  "Do not search the Gateway, the Workboard or SQLite files for it.";

// Exact id, or an unambiguous prefix of at least MIN_CARD_ID_PREFIX characters.
// Returns { card } or { error, statusCode, candidates } or { card: null } when
// nothing in the cache matches (the caller may then ask the Gateway for that one id).
export function matchCardId(cardId, cards) {
  const id = String(cardId ?? "").trim();
  const exact = cards.find((card) => card.id === id);
  if (exact) return { card: exact };
  if (id.length < MIN_CARD_ID_PREFIX) return { card: null };
  const lower = id.toLowerCase();
  const byPrefix = cards.filter((card) => typeof card.id === "string" && card.id.length > id.length && card.id.toLowerCase().startsWith(lower));
  if (byPrefix.length === 1) return { card: byPrefix[0] };
  if (byPrefix.length > 1) {
    const candidates = byPrefix.slice(0, MAX_SUGGESTIONS).map(describe);
    return {
      card: null,
      statusCode: 409,
      candidates,
      error: `Card id prefix ${id} matches ${byPrefix.length} cards: ${candidates.map(formatCandidate).join("; ")}. ${CARD_ID_ADVICE}`,
    };
  }
  return { card: null };
}

// The closest running cards to an unknown id: same leading 8 characters, or
// at most two single-character edits away.
export function closestRunningCards(cardId, cards) {
  const id = String(cardId ?? "").trim().toLowerCase();
  if (!id) return [];
  const head = id.slice(0, MIN_CARD_ID_PREFIX);
  const scored = [];
  for (const card of cards) {
    if (!isRunning(card) || typeof card.id !== "string") continue;
    const other = card.id.toLowerCase();
    const distance = boundedEditDistance(id, other, MAX_EDIT_DISTANCE);
    const samePrefix = head.length === MIN_CARD_ID_PREFIX && other.startsWith(head);
    if (distance <= MAX_EDIT_DISTANCE || samePrefix) scored.push({ card, distance });
  }
  scored.sort((a, b) => a.distance - b.distance || String(a.card.id).localeCompare(String(b.card.id)));
  return scored.slice(0, MAX_SUGGESTIONS).map(({ card }) => describe(card));
}

export function cardNotFound(cardId, cards) {
  const candidates = closestRunningCards(cardId, cards);
  const hint = candidates.length
    ? ` Did you mean ${candidates.map(formatCandidate).join("; ")}?`
    : " No running card has a similar id.";
  return {
    statusCode: 404,
    candidates,
    error: `Workboard card not found: ${cardId}.${hint} ${CARD_ID_ADVICE}`,
  };
}

function isRunning(card) {
  return card.status === "running" || card.execution?.status === "running";
}

function describe(card) {
  return { id: card.id, title: card.title ?? null, status: card.status ?? null };
}

function formatCandidate(candidate) {
  return candidate.title ? `${candidate.id} (${candidate.title})` : candidate.id;
}

// Levenshtein distance, giving up as soon as it must exceed `limit`.
export function boundedEditDistance(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      current.push(value);
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length];
}
