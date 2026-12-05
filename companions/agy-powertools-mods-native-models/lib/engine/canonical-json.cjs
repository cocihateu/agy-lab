// Derived from agy-lab; MIT, Copyright (c) 2026 Fanch-hui. See THIRD_PARTY_NOTICES.md.
'use strict';

function orderedJsonValue(value) {
  if (Array.isArray(value)) return value.map(orderedJsonValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, orderedJsonValue(value[key])]));
}

function orderedJsonObject(value) {
  return Array.isArray(value) ? value : orderedJsonValue(value);
}

module.exports = { orderedJsonValue, orderedJsonObject };
