const regions = new Intl.DisplayNames(['zh-CN'], {type: 'region', fallback: 'none'});
const regionOverrides = {HK: '中国香港', MO: '中国澳门', TW: '中国台湾'};

export function countryName(code) {
  return regionOverrides[code] || regions.of(code) || code;
}

export function normalizeCityName(name) {
  return name.normalize('NFKD').toLowerCase().replace(/[\p{M}\p{P}\s]/gu, '');
}

export function cityNames(row) {
  return [row[1], row[2], ...row[7]].filter(Boolean);
}

const normalized = new WeakMap();
function searchNames(row) {
  if (!normalized.has(row)) normalized.set(row, cityNames(row).map(normalizeCityName));
  return normalized.get(row);
}

export function searchCities(rows, query, limit = 12) {
  const needle = normalizeCityName(query);
  if (!needle) return [];
  const matches = [];
  for (const row of rows) {
    const names = searchNames(row);
    const rank = names.includes(needle) ? 0 : names.some(name => name.startsWith(needle)) ? 1 : names.some(name => name.includes(needle)) ? 2 : -1;
    if (rank !== -1) matches.push({row, rank});
  }
  return matches.sort((a, b) => a.rank - b.rank || b.row[8] - a.row[8]).slice(0, limit).map(match => match.row);
}
