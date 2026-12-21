export const configurationRoot = 'https://saleslistforplanning-default-rtdb.asia-southeast1.firebasedatabase.app/commerce/config';

export function commerceKey(chassis) {
  return String(chassis).trim().replace(/[.#$\[\]/\s]/g, '_').slice(0, 200);
}

const autory48VBms = /\bBMPRO[\s-]+AUTORY[\s-]+48\s*V[\s-]+BMS\b/i;
const absentOption = /^(?:no\b|none\b|without\b|not (?:fitted|installed|selected|included|applicable)\b|false$|0$|n\/a$)/i;

export function vehicleConfigurationFacts(config) {
  let has48V = false;
  const colours = {exteriorColour: '', decals: '', colourTheme: ''};
  const fields = new Map([['exterior colour','exteriorColour'], ['decals colour','decals'], ['interior colour theme','colourTheme']]);
  for (const group of Object.values(config?.groups || {})) {
    if (!group || typeof group !== 'object') continue;
    const pairs = group.c ? Object.values(group.c) : Object.entries(group);
    for (const pair of pairs) {
      if (!Array.isArray(pair) || typeof pair[0] !== 'string') continue;
      const name = pair[0].trim();
      const value = String(pair[1] ?? '').trim();
      if (value && !absentOption.test(value) && !absentOption.test(name) && autory48VBms.test(name + ' ' + value)) {
        has48V = true;
      }
      const field = fields.get(name.toLowerCase().replace(/\s+/g, ' '));
      if (field && value && !colours[field].split('; ').includes(value)) {
        colours[field] = colours[field] ? colours[field] + '; ' + value : value;
      }
    }
  }
  return {...colours, has48V};
}
