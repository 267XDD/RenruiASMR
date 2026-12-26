'use strict';

// Map a displayed page to a continuous range of source records.
module.exports = async function workPage(page, read) {
  const size = 16, sourceSize = 14;
  const start = (page - 1) * size;
  const first = Math.floor(start / sourceSize) + 1;
  const offset = start % sourceSize;
  const data = await read(first);
  const last = Math.max(first, data.maxPage);
  const cards = data.cards.slice(offset);
  let tail = first === last ? data : null;
  const needNext = first < last && cards.length < size;
  // Only the last source page can affect the final page count.
  const upper = Math.ceil(last * sourceSize / size);
  const needTail = !tail && (!needNext || first + 1 !== last) &&
    Math.ceil(((last - 1) * sourceSize + 1) / size) !== upper;
  const [next, tailPage] = await Promise.all([
    needNext ? read(first + 1) : null,
    needTail ? read(last) : null
  ]);
  if (next) {
    cards.push(...next.cards.slice(0, size - cards.length));
    if (first + 1 === last) tail = next;
  }
  if (tailPage) tail = tailPage;
  const total = (last - 1) * sourceSize + (tail ? tail.cards.length : sourceSize);
  const maxPage = Math.max(1, Math.ceil(total / size));
  if (page > maxPage) return workPage(maxPage, read);
  return { ...data, cards, currentPage: page, maxPage };
};
